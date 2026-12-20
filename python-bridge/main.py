"""
BBK Gym Hardware Bridge - Python Service
FastAPI-based service for hardware communication
"""

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from contextlib import asynccontextmanager
import asyncio
import logging
from datetime import datetime
from typing import Dict, List, Optional
import json
import sys
from pathlib import Path

from fingerprint_service import FingerprintService
from doorlock_service import DoorLockService
from websocket_manager import WebSocketManager

# Create logs directory (absolute when frozen so EXE never crashes on cwd)
import os

def _app_base_dir() -> Path:
    if getattr(sys, 'frozen', False):
        # EXE lives in python-bridge/; app root is parent
        return Path(sys.executable).resolve().parent.parent
    return Path(__file__).resolve().parent.parent

def _bridge_dir() -> Path:
    if getattr(sys, 'frozen', False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent

_logs_dir = _bridge_dir() / 'logs'
os.makedirs(_logs_dir, exist_ok=True)

# Configure logging — avoid StreamHandler when frozen (noconsole EXE has no stdout)
_log_handlers = [
    logging.FileHandler(_logs_dir / 'python-bridge.log', encoding='utf-8'),
]
if not getattr(sys, 'frozen', False) or sys.stdout is not None:
    try:
        _log_handlers.append(logging.StreamHandler())
    except Exception:
        pass

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    handlers=_log_handlers,
    force=True,
)
logger = logging.getLogger(__name__)

# Global services
fingerprint_service: Optional[FingerprintService] = None
doorlock_service: Optional[DoorLockService] = None
ws_manager: WebSocketManager = WebSocketManager()
_app_config: Optional[Dict] = None

# WebSocket connection tracking
mirror_connections = set()
attendance_connections = set()


def load_config():
    """Load configuration from config.json"""
    if getattr(sys, 'frozen', False):
        config_path = Path(sys.executable).resolve().parent.parent / "config.json"
        logger.info(f"[Frozen] Looking for config at: {config_path}")
    else:
        config_path = Path(__file__).resolve().parent.parent / "config.json"
        logger.info(f"[Script] Looking for config at: {config_path}")
    
    if config_path.exists():
        logger.info(f"Config file found: {config_path}")
        with open(config_path, 'r', encoding='utf-8') as f:
            return json.load(f)
    logger.warning(f"Config file not found: {config_path}")
    return None


def _hardware_status_payload() -> Dict:
    """Safe status snapshot for health / UI (never throws)."""
    fp_connected = False
    fp_info = None
    door_connected = False
    door_port = None
    try:
        if fingerprint_service:
            fp_connected = bool(fingerprint_service.is_connected())
            if fp_connected:
                try:
                    fp_info = fingerprint_service.get_device_info()
                except Exception as e:
                    fp_info = {"error": str(e)}
    except Exception:
        pass
    try:
        if doorlock_service:
            door_connected = bool(doorlock_service.is_connected())
            door_port = doorlock_service.port
    except Exception:
        pass
    return {
        "fingerprint": {
            "connected": fp_connected,
            "device_info": fp_info,
            "ip": getattr(fingerprint_service, "ip", None) if fingerprint_service else None,
        },
        "doorlock": {
            "connected": door_connected,
            "port": door_port,
        },
    }


async def _broadcast_hardware_status(extra: Optional[Dict] = None):
    payload = {
        "type": "hardware_status",
        **_hardware_status_payload(),
    }
    if extra:
        payload.update(extra)
    try:
        await ws_manager.broadcast(payload)
    except Exception as e:
        logger.warning(f"Could not broadcast hardware_status: {e}")


async def init_or_retry_hardware(reason: str = "startup") -> Dict:
    """
    Connect fingerprint + door lock. Failures are non-fatal.
    Safe to call repeatedly from the Try Again button.
    """
    global fingerprint_service, doorlock_service, _app_config

    config = _app_config if _app_config is not None else load_config()
    _app_config = config
    result = {
        "success": True,
        "reason": reason,
        "fingerprint": {"connected": False, "error": None},
        "doorlock": {"connected": False, "error": None},
    }

    # --- Door lock (optional) ---
    try:
        doorlock_port = "COM7"
        doorlock_baudrate = 9600
        if config and "hardware" in config and "doorlock" in config["hardware"]:
            doorlock_port = config["hardware"]["doorlock"].get("port", "COM7")
            doorlock_baudrate = config["hardware"]["doorlock"].get("baudrate", 9600)

        # Tear down previous attempt
        if doorlock_service:
            try:
                doorlock_service.disconnect()
            except Exception:
                pass
            doorlock_service = None

        logger.info(f"[{reason}] Door lock: trying {doorlock_port} @ {doorlock_baudrate}")
        svc = DoorLockService(port=doorlock_port, baudrate=doorlock_baudrate)
        if svc.connect():
            doorlock_service = svc
            result["doorlock"]["connected"] = True
            logger.info(f"[{reason}] Door lock connected on {doorlock_port}")
        else:
            result["doorlock"]["error"] = f"Could not open {doorlock_port}"
            logger.warning(f"[{reason}] Door lock not available on {doorlock_port} — continuing")
    except Exception as e:
        result["doorlock"]["error"] = str(e)
        doorlock_service = None
        logger.warning(f"[{reason}] Door lock failed (non-fatal): {e}")

    # --- Fingerprint (optional) ---
    try:
        fingerprint_ip = "192.168.1.201"
        fingerprint_port = 4370
        fingerprint_timeout = 5  # FitTrackPro gym uses timeout=5
        force_udp = False
        if config and "hardware" in config and "fingerprint" in config["hardware"]:
            fingerprint_ip = str(config["hardware"]["fingerprint"].get("ip", fingerprint_ip)).strip()
            fingerprint_port = int(config["hardware"]["fingerprint"].get("port", fingerprint_port) or 4370)
            fingerprint_timeout = int(
                config["hardware"]["fingerprint"].get("timeout", fingerprint_timeout) or fingerprint_timeout
            )
            force_udp = bool(config["hardware"]["fingerprint"].get("force_udp", False))
            # Keep close to FitTrackPro (5); allow up to 15 if configured
            fingerprint_timeout = max(5, min(fingerprint_timeout, 15))

        if fingerprint_service:
            try:
                await fingerprint_service.stop_capture()
            except Exception:
                pass
            try:
                fingerprint_service.disconnect()
            except Exception:
                pass
            fingerprint_service = None

        logger.info(
            f"[{reason}] Fingerprint: trying {fingerprint_ip}:{fingerprint_port} "
            f"(timeout={fingerprint_timeout}s, force_udp={force_udp}) [FitTrackPro-compatible]"
        )
        loop = asyncio.get_event_loop()
        svc = FingerprintService(
            ip=fingerprint_ip,
            port=fingerprint_port,
            timeout=fingerprint_timeout,
            ws_manager=ws_manager,
            force_udp=force_udp,
            ommit_ping=True,
        )
        connected = await loop.run_in_executor(None, svc.connect)
        if connected:
            fingerprint_service = svc
            result["fingerprint"]["connected"] = True
            asyncio.create_task(fingerprint_service.start_live_capture())
            logger.info(f"[{reason}] Fingerprint connected")
        else:
            result["fingerprint"]["error"] = f"Could not connect to {fingerprint_ip}:{fingerprint_port}"
            logger.warning(f"[{reason}] Fingerprint not connected — continuing")
    except Exception as e:
        result["fingerprint"]["error"] = str(e)
        fingerprint_service = None
        logger.warning(f"[{reason}] Fingerprint failed (non-fatal): {e}")

    result["success"] = True  # bridge itself is fine even if hardware offline
    await _broadcast_hardware_status({"reason": reason, "retry_result": result})
    return result


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Application lifecycle — server starts immediately; hardware connects in background."""
    global _app_config

    logger.info("Starting Python Hardware Bridge...")
    _app_config = load_config()

    # Connect hardware AFTER the server is accepting requests (non-blocking for /health)
    async def _bg_connect():
        await asyncio.sleep(0.2)
        try:
            await init_or_retry_hardware("startup")
            logger.info("[STARTED] Python Bridge ready (hardware optional)")
        except Exception as e:
            logger.error(f"Background hardware init error (non-fatal): {e}")

    bg_task = asyncio.create_task(_bg_connect())

    try:
        yield
    finally:
        logger.info("Shutting down services...")
        bg_task.cancel()
        try:
            if fingerprint_service:
                fingerprint_service.disconnect()
        except Exception:
            pass
        try:
            if doorlock_service:
                doorlock_service.disconnect()
        except Exception:
            pass
        logger.info("Services stopped")


# Create FastAPI app
app = FastAPI(
    title="BBK Hardware Bridge",
    version="1.0.4",
    lifespan=lifespan
)

# CORS middleware - Allow all origins for cloud deployment
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)

# Add explicit OPTIONS handler for all routes
@app.options("/{full_path:path}")
async def options_handler(full_path: str):
    """Handle OPTIONS requests for CORS preflight"""
    return {}


# ==================== Health Check ====================

@app.get("/health")
async def health_check():
    """Health check endpoint — always 200 if the bridge process is up."""
    return {
        "status": "healthy",
        "version": "1.0.4",
        "timestamp": datetime.now().isoformat(),
        "services": _hardware_status_payload(),
    }


@app.post("/hardware/retry")
async def hardware_retry():
    """Try connecting fingerprint + door lock again (used by Try Again button)."""
    result = await init_or_retry_hardware("retry")
    return result


@app.get("/hardware/status")
async def hardware_status():
    """Current hardware connection status."""
    return {"success": True, **_hardware_status_payload()}


# ==================== WebSocket Endpoint ====================

@app.websocket("/ws/events")
async def websocket_endpoint(websocket: WebSocket):
    """
    WebSocket endpoint for real-time hardware events
    Electron connects here to receive finger scans, device status, etc.
    """
    await ws_manager.connect(websocket)
    logger.info(f"WebSocket client connected: {websocket.client}")
    
    try:
        while True:
            # Keep connection alive and listen for commands from Electron
            data = await websocket.receive_text()
            message = json.loads(data)
            
            # Handle commands from Electron
            await handle_electron_command(message, websocket)
            
    except WebSocketDisconnect:
        ws_manager.disconnect(websocket)
        logger.info(f"WebSocket client disconnected: {websocket.client}")
    except Exception as e:
        logger.error(f"WebSocket error: {e}")
        ws_manager.disconnect(websocket)


async def handle_electron_command(message: Dict, websocket: WebSocket):
    """Handle commands from Electron"""
    command = message.get("action")
    payload = message.get("payload", {})
    request_id = message.get("request_id")
    
    async def _send_response(result: Dict):
        try:
            await websocket.send_json({
                "type": "response",
                "request_id": request_id,
                "data": result
            })
        except Exception as send_err:
            logger.error(f"Failed to send WS response for {command}: {send_err}")

    try:
        # Enroll blocks on the device for up to ~2 minutes. Run it as a task so
        # the WebSocket receive loop stays alive (other commands + heartbeats).
        if command == "enroll_fingerprint":
            async def _enroll_and_reply():
                try:
                    result = await enroll_fingerprint_command(payload)
                except Exception as e:
                    logger.error(f"enroll_fingerprint task error: {e}")
                    result = {"success": False, "error": str(e)}
                await _send_response(result)

            asyncio.create_task(_enroll_and_reply())
            return

        if command == "get_users":
            result = await get_users_command()
        elif command == "delete_user":
            result = await delete_user_command(payload)
        elif command == "sync_user":
            result = await sync_user_command(payload)
        elif command == "reconnect_device":
            result = await reconnect_device_command()
        elif command == "retry_hardware":
            result = await init_or_retry_hardware("retry")
        elif command == "open_door":
            result = await open_door_command(payload)
        else:
            result = {"success": False, "error": "Unknown command"}
        
        await _send_response(result)
        
    except Exception as e:
        await _send_response({"success": False, "error": str(e)})


# ==================== Fingerprint Endpoints ====================

@app.post("/fingerprint/connect")
async def connect_fingerprint(ip: str = "192.168.1.201", port: int = 4370):
    """Connect to fingerprint device (creates service if needed)."""
    global fingerprint_service, _app_config
    try:
        if _app_config is None:
            _app_config = load_config() or {}
        if "hardware" not in _app_config:
            _app_config["hardware"] = {}
        if "fingerprint" not in _app_config["hardware"]:
            _app_config["hardware"]["fingerprint"] = {}
        _app_config["hardware"]["fingerprint"]["ip"] = ip
        _app_config["hardware"]["fingerprint"]["port"] = port

        result = await init_or_retry_hardware("api_connect")
        return {
            "success": result["fingerprint"]["connected"],
            "message": "Connected" if result["fingerprint"]["connected"] else "Not connected",
            "error": result["fingerprint"].get("error"),
            "services": _hardware_status_payload(),
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fingerprint/disconnect")
async def disconnect_fingerprint():
    """Disconnect from fingerprint device"""
    try:
        if fingerprint_service:
            fingerprint_service.disconnect()
        return {"success": True, "message": "Disconnected from fingerprint device"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fingerprint/enroll")
async def enroll_fingerprint(user_id: int, name: str = "", finger_id: int = 0, replace: int = 0):
    """
    Enroll or update fingerprint on device.
    replace=1 deletes existing device user first (Update Fingerprint).
    """
    try:
        if not fingerprint_service:
            await init_or_retry_hardware("pre_enroll")
        if not fingerprint_service:
            raise HTTPException(status_code=503, detail="Fingerprint service not available")
        result = await fingerprint_service.enroll_user(
            user_id, name, finger_id, replace=bool(replace)
        )
        return result
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fingerprint/capture/start")
async def start_fingerprint_capture():
    """Start live capture mode for real-time attendance"""
    try:
        if not fingerprint_service:
            raise HTTPException(status_code=503, detail="Fingerprint service not available")
        
        if fingerprint_service.is_capturing:
            return {"success": True, "message": "Live capture already running"}
        
        # Start live capture in background
        asyncio.create_task(fingerprint_service.start_live_capture())
        
        return {
            "success": True,
            "message": "Live capture started"
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fingerprint/capture/stop")
async def stop_fingerprint_capture():
    """Stop live capture mode"""
    try:
        if not fingerprint_service:
            raise HTTPException(status_code=503, detail="Fingerprint service not available")
        
        fingerprint_service.stop_live_capture()
        
        return {
            "success": True,
            "message": "Live capture stopped"
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/fingerprint/capture/status")
async def get_capture_status():
    """Get live capture status"""
    try:
        if not fingerprint_service:
            return {
                "success": False,
                "is_capturing": False,
                "message": "Fingerprint service not available"
            }
        
        return {
            "success": True,
            "is_capturing": fingerprint_service.is_capturing,
            "is_connected": fingerprint_service.is_connected()
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/fingerprint/users")
async def get_users():
    """Get all users from fingerprint device"""
    try:
        users = fingerprint_service.get_users()
        return {
            "success": True,
            "count": len(users),
            "users": [
                {
                    "uid": user.uid,
                    "user_id": user.user_id,
                    "name": user.name,
                    "privilege": user.privilege
                }
                for user in users
            ]
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.delete("/fingerprint/user/{user_id}")
async def delete_user(user_id: int):
    """Delete user from fingerprint device"""
    try:
        result = fingerprint_service.delete_user(user_id)
        return {"success": True, "message": f"User {user_id} deleted"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/fingerprint/attendance")
async def get_attendance():
    """Get attendance records from device"""
    try:
        records = fingerprint_service.get_attendance()
        return {
            "success": True,
            "count": len(records),
            "records": [
                {
                    "user_id": record.user_id,
                    "timestamp": record.timestamp.isoformat(),
                    "punch_type": record.punch
                }
                for record in records
            ]
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/fingerprint/clear-attendance")
async def clear_attendance():
    """Clear all attendance records from device"""
    try:
        fingerprint_service.clear_attendance()
        return {"success": True, "message": "Attendance cleared"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ==================== Door Lock Endpoints ====================

@app.post("/doorlock/open")
async def open_door(duration: int = 5):
    """
    Open door lock for specified duration (seconds)
    """
    try:
        result = doorlock_service.open_door(duration)
        return {
            "success": True,
            "message": f"Door opened for {duration} seconds",
            "duration": duration
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/doorlock/close")
async def close_door():
    """Close door lock immediately"""
    try:
        doorlock_service.close_door()
        return {"success": True, "message": "Door closed"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/doorlock/status")
async def door_status():
    """Get door lock status"""
    try:
        return {
            "success": True,
            "connected": doorlock_service.is_connected(),
            "port": doorlock_service.port,
            "baudrate": doorlock_service.baudrate
        }
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


# ==================== Command Handlers ====================

async def enroll_fingerprint_command(payload: Dict):
    """Handle enrollment command from Electron"""
    global fingerprint_service
    user_id = payload.get("user_id")
    name = payload.get("name", "")
    finger_id = payload.get("finger_id", 0)
    replace = bool(payload.get("replace", False))
    
    if not user_id:
        return {"success": False, "error": "user_id is required"}

    # Ensure service exists; enroll_user opens its own fresh ZK session
    if not fingerprint_service:
        await init_or_retry_hardware("pre_enroll")
    if not fingerprint_service:
        return {
            "success": False,
            "error": "Fingerprint device not connected. Use Hardware → Try Again after the device is online."
        }
    
    result = await fingerprint_service.enroll_user(user_id, name, finger_id, replace=replace)
    return result


async def get_users_command():
    """Handle get users command"""
    if not fingerprint_service or not fingerprint_service.is_connected():
        return {"success": False, "error": "Fingerprint device not connected", "users": []}
    users = fingerprint_service.get_users()
    return {
        "success": True,
        "users": [{"uid": u.uid, "user_id": u.user_id, "name": u.name} for u in users]
    }


async def delete_user_command(payload: Dict):
    """Handle delete user command"""
    user_id = payload.get("user_id")
    if not user_id:
        return {"success": False, "error": "user_id is required"}
    
    fingerprint_service.delete_user(user_id)
    return {"success": True, "message": f"User {user_id} deleted"}


async def sync_user_command(payload: Dict):
    """Handle sync user command (add user with template)"""
    # This would require template data from cloud
    # Implementation depends on your cloud API structure
    return {"success": True, "message": "Sync not yet implemented"}


async def reconnect_device_command():
    """Reconnect fingerprint + door (safe when previously offline)."""
    try:
        return await init_or_retry_hardware("reconnect")
    except Exception as e:
        logger.error(f"reconnect_device_command error: {e}")
        return {"success": False, "error": str(e)}


async def open_door_command(payload: Dict):
    """Handle door open command"""
    global doorlock_service
    
    if not doorlock_service:
        return {"success": False, "error": "Door lock service not available"}
    
    try:
        duration = payload.get("duration", 10)  # Default 10 seconds
        result = doorlock_service.open_door(duration)
        return {"success": True, "message": f"Door opened for {duration} seconds"}
    except Exception as e:
        logger.error(f"Door open error: {e}")
        return {"success": False, "error": str(e)}


# ==================== Screen Mirror WebSocket ====================

@app.websocket("/ws/mirror")
async def mirror_websocket(websocket: WebSocket):
    """Screen mirroring WebSocket for employee dashboard → member screen"""
    global mirror_connections
    await websocket.accept()
    mirror_connections.add(websocket)
    logger.info(f"[Mirror] New connection. Total: {len(mirror_connections)}")
    
    try:
        while True:
            data = await websocket.receive_json()
            logger.info(f"[Mirror] Broadcasting: {data.get('action')} - {data.get('type')}")
            
            # Broadcast to all OTHER connected screens (don't send back to sender)
            disconnected = set()
            for conn in mirror_connections:
                if conn != websocket:
                    try:
                        await conn.send_json(data)
                        logger.info(f"[Mirror] Sent to connection successfully")
                    except Exception as e:
                        logger.warning(f"[Mirror] Failed to send to connection: {e}")
                        disconnected.add(conn)
            
            # Remove disconnected clients
            for conn in disconnected:
                mirror_connections.discard(conn)
    
    except WebSocketDisconnect:
        mirror_connections.discard(websocket)
        logger.info(f"[Mirror] Client disconnected. Remaining: {len(mirror_connections)}")
    except Exception as e:
        logger.error(f"[Mirror] Error: {e}")
        mirror_connections.discard(websocket)


@app.websocket("/ws/attendance")
async def attendance_websocket(websocket: WebSocket):
    """Attendance WebSocket for fingerprint events"""
    global attendance_connections
    await websocket.accept()
    attendance_connections.add(websocket)
    logger.info(f"[Attendance] New connection. Total: {len(attendance_connections)}")
    
    try:
        # Keep connection alive, just receive data but don't process
        while True:
            await websocket.receive_text()
    
    except WebSocketDisconnect:
        attendance_connections.discard(websocket)
        logger.info(f"[Attendance] Client disconnected. Remaining: {len(attendance_connections)}")
    except Exception as e:
        logger.error(f"[Attendance] Error: {e}")
        attendance_connections.discard(websocket)


# ==================== Root Endpoint ====================

@app.get("/")
async def root():
    """Root endpoint"""
    return {
        "service": "BBK Hardware Bridge",
        "version": "1.0.0",
        "status": "running",
        "endpoints": {
            "health": "/health",
            "websocket": "/ws/events",
            "docs": "/docs"
        }
    }


@app.get("/gym-config")
async def get_gym_config():
    """Get gym configuration (gym_id)"""
    config = load_config()
    return {
        "success": True,
        "gym_id": config.get("gym_id", 1) if config else 1,
        "gym_name": config.get("gym_name", "BBK Fitness") if config else "BBK Fitness"
    }


if __name__ == "__main__":
    import multiprocessing
    multiprocessing.freeze_support()
    import uvicorn
    
    # Use simple logging config to avoid stdout.isatty() errors in frozen EXE
    uvicorn.run(
        app,
        host="0.0.0.0",
        port=8000,
        log_level="info",
        access_log=False,
        log_config=None  # Disable uvicorn's custom log config
    )
