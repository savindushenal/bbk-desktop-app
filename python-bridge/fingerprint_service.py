"""
Fingerprint Service - ZKTeco Device Integration
Matches FitTrackPro gym/main.py connection style (proven in production).
"""

from zk import ZK, const
from zk.user import User
from zk.finger import Finger
from zk.attendance import Attendance
from zk.exception import ZKErrorResponse, ZKNetworkError
import asyncio
import json
import logging
import subprocess
import time
from typing import List, Dict, Optional, Any
from datetime import datetime

logger = logging.getLogger(__name__)

# #region agent log
_AGENT_LOG_PATH = r"e:\githubNew\bbk\debug-cf4281.log"


def _agent_log(hypothesis_id: str, location: str, message: str, data: Optional[Dict] = None):
    try:
        payload = {
            "sessionId": "cf4281",
            "hypothesisId": hypothesis_id,
            "location": location,
            "message": message,
            "data": data or {},
            "timestamp": int(time.time() * 1000),
        }
        with open(_AGENT_LOG_PATH, "a", encoding="utf-8") as f:
            f.write(json.dumps(payload, default=str) + "\n")
    except Exception:
        pass
# #endregion


def _windows_ping(ip: str, timeout_ms: int = 2000) -> bool:
    """Reliable Windows ping (pyzk's internal ping is broken with shell=False)."""
    try:
        r = subprocess.run(
            ["ping", "-n", "1", "-w", str(timeout_ms), str(ip)],
            capture_output=True,
            timeout=max(3, (timeout_ms // 1000) + 2),
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return r.returncode == 0
    except Exception as e:
        logger.warning(f"Ping helper failed for {ip}: {e}")
        return False


class FingerprintService:
    def __init__(
        self,
        ip: str,
        port: int = 4370,
        timeout: int = 5,
        ws_manager=None,
        force_udp: bool = False,
        ommit_ping: bool = True,
    ):
        """
        Same constructor shape as FitTrackPro gym:
          ZK(ip, port=4370, timeout=5, password=0, force_udp=False, ommit_ping=...)

        ommit_ping defaults True because pyzk's built-in Windows ping is unreliable
        inside a frozen EXE (system ping can work while pyzk still fails).
        """
        self.ip = str(ip).strip()
        self.port = int(port)
        self.timeout = int(timeout) if timeout else 5
        self.ws_manager = ws_manager
        self.force_udp = bool(force_udp)
        # Always skip pyzk ICMP — we do our own ping for diagnostics only
        self.ommit_ping = True
        self.event_loop = None

        self.zk = self._make_zk()
        self.conn = None
        self.is_capturing = False
        self._last_scan_times: Dict[int, float] = {}
        self._capture_future: Optional[Any] = None
        # Bumped on each new capture start / forced stop so orphaned workers
        # cannot clear is_capturing on a newer capture session.
        self._capture_generation: int = 0
        self._enroll_lock: Optional[asyncio.Lock] = None
        self._reconnect_in_progress = False
        # #region agent log
        self._last_scan_monotonic: float = 0.0
        self._capture_none_count: int = 0
        self._capture_started_at: Optional[float] = None
        # #endregion

        logger.info(
            f"Fingerprint service initialized for {self.ip}:{self.port} "
            f"(timeout={self.timeout}s, force_udp={self.force_udp}, ommit_ping=True) "
            f"[FitTrackPro-compatible]"
        )

    def _make_zk(self) -> ZK:
        # Exact FitTrackPro args, except ommit_ping=True for EXE reliability
        return ZK(
            self.ip,
            port=self.port,
            timeout=self.timeout,
            password=0,
            force_udp=self.force_udp,
            ommit_ping=True,
        )

    def _get_enroll_lock(self) -> asyncio.Lock:
        if self._enroll_lock is None:
            self._enroll_lock = asyncio.Lock()
        return self._enroll_lock

    def connect(self):
        """
        Connect exactly like FitTrackPro live_capture_thread:
            self.conn = self.zk.connect()
        No disable_device / firmware probes here (those cause request timeouts).
        """
        if self.conn:
            logger.warning("Already connected to device")
            return True

        reachable = _windows_ping(self.ip)
        logger.info(
            f"Pre-check ping {self.ip}: {'OK' if reachable else 'FAILED'} "
            f"(informational only — connecting anyway like FitTrackPro)"
        )

        try:
            # Recreate ZK object fresh each connect (matches fingerPrint_connect + zk.connect)
            self.zk = self._make_zk()
            logger.info(
                f"Connecting ZKTeco at {self.ip}:{self.port} "
                f"(timeout={self.timeout}s, force_udp={self.force_udp})..."
            )
            self.conn = self.zk.connect()
            logger.info(f"Connected to fingerprint device at {self.ip}:{self.port}")
            return True

        except ZKNetworkError as e:
            self.conn = None
            logger.error(f"ZKNetworkError connecting to {self.ip}:{self.port}: {e}")
            raise Exception(f"Cannot connect to device at {self.ip}:{self.port}: {e}")
        except Exception as e:
            self.conn = None
            logger.error(f"Error connecting to device at {self.ip}:{self.port}: {e}")
            raise

    def disconnect(self):
        """Disconnect from fingerprint device"""
        try:
            self.stop_live_capture()
            if self.conn:
                try:
                    self.conn.disconnect()
                except Exception as e:
                    logger.warning(f"Error during conn.disconnect(): {e}")
                self.conn = None
                logger.info("Disconnected from fingerprint device")
        except Exception as e:
            logger.error(f"Error disconnecting: {e}")
            self.conn = None

    def reconnect(self):
        """Reconnect to device (synchronous). Caller should restart live capture."""
        logger.info("Attempting to reconnect to device...")
        self.disconnect()
        time.sleep(1)
        self.zk = self._make_zk()
        self.connect()

    def is_connected(self) -> bool:
        return self.conn is not None
    
    def get_device_info(self) -> Dict:
        """Get device information"""
        if not self.conn:
            return {"error": "Not connected"}
        
        try:
            return {
                "firmware": self.conn.get_firmware_version(),
                "serial_number": self.conn.get_serialnumber(),
                "platform": self.conn.get_platform(),
                "device_name": self.conn.get_device_name(),
                "face_version": self.conn.get_face_version() if hasattr(self.conn, 'get_face_version') else None,
                "fp_version": self.conn.get_fp_version() if hasattr(self.conn, 'get_fp_version') else None,
                "user_count": len(self.get_users()),
                "attendance_count": len(self.get_attendance())
            }
        except Exception as e:
            logger.error(f"Error getting device info: {e}")
            return {"error": str(e)}
    
    def get_users(self) -> List[User]:
        """Get all users from device"""
        if not self.conn:
            raise Exception("Not connected to device")
        
        try:
            users = self.conn.get_users()
            logger.info(f"Retrieved {len(users)} users from device")
            return users
        except Exception as e:
            logger.error(f"Error getting users: {e}")
            raise
    
    def get_attendance(self) -> List[Attendance]:
        """Get all attendance records from device"""
        if not self.conn:
            raise Exception("Not connected to device")
        
        try:
            attendances = self.conn.get_attendance()
            logger.info(f"Retrieved {len(attendances)} attendance records")
            return attendances
        except Exception as e:
            logger.error(f"Error getting attendance: {e}")
            raise
    
    def clear_attendance(self):
        """Clear all attendance records from device"""
        if not self.conn:
            raise Exception("Not connected to device")
        
        try:
            self.conn.clear_attendance()
            logger.info("Attendance records cleared")
        except Exception as e:
            logger.error(f"Error clearing attendance: {e}")
            raise

    def _capture_stop_timeout(self) -> float:
        """ZK live_capture often needs one full device timeout (+buffer) to exit."""
        return max(float(self.timeout or 5) + 5.0, 15.0)

    async def _wait_for_capture_stop(self, timeout: Optional[float] = None):
        """Wait for the live-capture worker to exit after stop was signaled."""
        if timeout is None:
            timeout = self._capture_stop_timeout()
        fut = self._capture_future
        if fut and not fut.done():
            try:
                await asyncio.wait_for(asyncio.wrap_future(fut), timeout=timeout)
            except asyncio.TimeoutError:
                logger.warning(
                    "Live capture worker did not stop within %.1fs — force-disconnect",
                    timeout,
                )
                # Invalidate orphaned worker so its finally cannot stomp a new session
                self._capture_generation += 1
                old_conn = self.conn
                self.conn = None
                if old_conn:
                    try:
                        loop = asyncio.get_event_loop()
                        await loop.run_in_executor(None, old_conn.disconnect)
                    except Exception as e:
                        logger.warning(f"Force-disconnect during capture stop: {e}")
                try:
                    await asyncio.wait_for(asyncio.wrap_future(fut), timeout=3.0)
                except Exception:
                    pass
            except Exception as e:
                logger.warning(f"Error waiting for capture stop: {e}")
        self._capture_future = None
        self.is_capturing = False

    async def _teardown_session(self):
        """
        Fully release the ZK device session before enroll/reconnect.
        ZKTeco devices typically allow only 1 concurrent TCP session — leaking
        sessions causes intermittent disconnects and blocks further enrollments.
        """
        loop = asyncio.get_event_loop()
        self.stop_live_capture()
        await self._wait_for_capture_stop()

        old_conn = self.conn
        self.conn = None
        if old_conn:
            try:
                await loop.run_in_executor(None, old_conn.disconnect)
                logger.info("✓ Old device session closed")
            except Exception as e:
                logger.warning(f"Error closing old session (continuing): {e}")

        # Brief settle so the device releases the previous session
        await asyncio.sleep(0.5)

    def _restart_capture_background(self):
        """Restart live capture without blocking the caller (critical for WS command loop)."""
        try:
            loop = self.event_loop or asyncio.get_event_loop()

            async def _restart():
                if not self.conn:
                    logger.warning("No device connection before capture restart — reconnecting...")
                    try:
                        await loop.run_in_executor(None, self.connect)
                    except Exception as e:
                        logger.error(f"Reconnect before capture restart failed: {e}")
                        return
                await self.start_live_capture()

            loop.create_task(_restart())
            logger.info("✓ Attendance capture restart scheduled (non-blocking)")
        except Exception as e:
            logger.error(f"Failed to schedule capture restart: {e}")
    
    async def enroll_user(self, user_id: int, name: str = "", finger_id: int = 0, replace: bool = False) -> Dict:
        """
        Enroll a new fingerprint - Matches FitTrackPro flow
        CRITICAL: Must call set_user() BEFORE enroll_user() for device to show UI

        replace=True: delete existing device user first (needed for Update Fingerprint)
        """
        async with self._get_enroll_lock():
            was_capturing = False
            try:
                logger.info(f"Starting enrollment for user {user_id}, finger {finger_id}, replace={replace}")
                # #region agent log
                _agent_log("C", "fingerprint_service.py:enroll_user:entry", "enroll start", {
                    "user_id": user_id, "finger_id": finger_id, "replace": replace,
                    "is_capturing": self.is_capturing, "has_conn": self.conn is not None,
                    "capture_future_done": None if self._capture_future is None else self._capture_future.done(),
                })
                # #endregion

                try:
                    finger_id = int(finger_id)
                except (TypeError, ValueError):
                    logger.warning(f"Invalid finger_id={finger_id!r}, defaulting to 0")
                    finger_id = 0
                
                was_capturing = self.is_capturing or (
                    self._capture_future is not None and not self._capture_future.done()
                )
                if was_capturing or self.conn:
                    logger.info("Tearing down live capture / session for enrollment...")
                    await self._teardown_session()
                    logger.info("✓ Session ready for enrollment")
                
                await self.emit_event({
                    "type": "enrollment_started",
                    "user_id": user_id,
                    "finger_id": finger_id,
                    "instructions": "Place finger on scanner - enrollment starting..."
                })
                
                logger.info("Creating fresh connection for enrollment (FitTrackPro style)...")
                
                start_time = time.time()
                loop = asyncio.get_event_loop()

                def fresh_connect():
                    self.zk = self._make_zk()
                    self.conn = self.zk.connect()
                    return True

                await loop.run_in_executor(None, fresh_connect)
                logger.info("✓ Fresh connection established for enrollment")

                # Update path: remove existing device user so re-enroll can succeed
                if replace:
                    def delete_existing():
                        try:
                            self.conn.delete_user(uid=user_id)
                            logger.info(f"Deleted existing device user {user_id} for re-enroll")
                        except Exception as e:
                            logger.warning(f"delete_user({user_id}) before replace (ok if missing): {e}")
                    await loop.run_in_executor(None, delete_existing)
                
                if not name:
                    name = f"User {user_id}"
                
                logger.info(f"Setting user in device: {name} (ID: {user_id})...")
                
                def set_user_sync():
                    privilege = const.USER_DEFAULT
                    password = ''
                    card = 0
                    self.conn.disable_device()
                    try:
                        try:
                            self.conn.set_user(
                                uid=user_id,
                                name=name,
                                privilege=privilege,
                                password=password,
                                group_id='',
                                user_id=str(user_id),
                                card=card,
                            )
                        except Exception as e:
                            logger.warning(f"set_user failed, trying save_user_template: {e}")
                            user_obj = User(
                                uid=user_id,
                                name=name,
                                privilege=privilege,
                                password=password,
                                group_id='',
                                user_id=str(user_id),
                                card=card,
                            )
                            self.conn.save_user_template(user_obj)
                            try:
                                self.conn.test_voice(0)
                            except Exception:
                                pass
                            self.conn.set_user(
                                uid=user_id,
                                name=name,
                                privilege=privilege,
                                password=password,
                                group_id='',
                                user_id=str(user_id),
                                card=card,
                            )
                        self.conn.refresh_data()
                    finally:
                        try:
                            self.conn.enable_device()
                        except Exception:
                            pass
                
                await loop.run_in_executor(None, set_user_sync)
                logger.info("✓ User set in device, data refreshed")
                
                await asyncio.sleep(0.2)
                logger.info(f"Calling conn.enroll_user({user_id}, {finger_id})...")
                await loop.run_in_executor(None, self.conn.enroll_user, user_id, finger_id)
                
                elapsed_time = time.time() - start_time
                logger.info(f"✓ Enrollment completed after {elapsed_time:.2f} seconds")
                
                try:
                    self.conn.test_voice(0)
                    logger.info("Played success sound on device")
                except Exception as e:
                    logger.warning(f"Could not play voice: {e}")
                
                await self.emit_event({
                    "type": "enrollment_complete",
                    "user_id": user_id,
                    "finger_id": finger_id,
                    "success": True
                })
                
                # #region agent log
                _agent_log("C", "fingerprint_service.py:enroll_user:success", "enroll success", {
                    "user_id": user_id, "was_capturing": was_capturing,
                    "will_restart_capture": True, "has_conn": self.conn is not None,
                })
                # #endregion
                # Always restart capture — otherwise enroll succeeds but attendance
                # dies until the middle app is restarted.
                logger.info("Restarting attendance capture after enrollment (non-blocking)...")
                self._restart_capture_background()
                
                return {
                    "success": True,
                    "user_id": user_id,
                    "finger_id": finger_id,
                    "message": "Fingerprint enrolled successfully",
                    "template": "UPDATED" if replace else "DEVICE_ENROLLED"
                }
                
            except Exception as e:
                logger.error(f"Error during enrollment: {e}")
                # #region agent log
                _agent_log("C", "fingerprint_service.py:enroll_user:error", "enroll error", {
                    "user_id": user_id, "error": str(e), "was_capturing": was_capturing,
                    "will_restart_capture": True,
                })
                # #endregion
                
                logger.info("Restarting attendance capture after enrollment error...")
                try:
                    self._restart_capture_background()
                except Exception:
                    pass
                
                if self.conn:
                    try:
                        self.conn.enable_device()
                    except Exception:
                        pass
                
                await self.emit_event({
                    "type": "enrollment_error",
                    "user_id": user_id,
                    "error": str(e)
                })
                
                return {
                    "success": False,
                    "error": str(e)
                }
    
    def delete_user(self, user_id: int):
        """Delete user from device"""
        if not self.conn:
            raise Exception("Not connected to device")
        
        try:
            self.conn.disable_device()
            self.conn.delete_user(uid=user_id)
            self.conn.enable_device()
            logger.info(f"User {user_id} deleted from device")
        except Exception as e:
            if self.conn:
                try:
                    self.conn.enable_device()
                except Exception:
                    pass
            logger.error(f"Error deleting user: {e}")
            raise
    
    async def start_live_capture(self):
        """
        Start live capture mode to detect finger scans in real-time.
        This coroutine blocks until capture stops — always launch via create_task().
        """
        if not self.conn:
            logger.error("Cannot start live capture: not connected")
            return
        
        if self.is_capturing:
            logger.warning("Live capture already running")
            return
        
        # Wait out any prior worker that is still exiting
        if self._capture_future and not self._capture_future.done():
            logger.warning("Previous capture future still running; waiting before restart")
            await self._wait_for_capture_stop()
        
        self._capture_generation += 1
        my_generation = self._capture_generation
        self.is_capturing = True
        logger.info(f"Starting live capture mode (generation={my_generation})...")
        # #region agent log
        self._capture_started_at = time.monotonic()
        self._capture_none_count = 0
        _agent_log("A", "fingerprint_service.py:start_live_capture", "live capture starting", {
            "has_conn": self.conn is not None, "ip": self.ip, "generation": my_generation,
        })
        # #endregion
        
        # Save event loop reference for thread worker
        self.event_loop = asyncio.get_event_loop()
        
        # Run the blocking live_capture in a thread executor; keep future for stop/join
        self._capture_future = self.event_loop.run_in_executor(
            None, self._live_capture_worker, my_generation
        )
        try:
            await self._capture_future
        finally:
            # Only clear flags if this task still owns the active generation
            if self._capture_generation == my_generation:
                self.is_capturing = False
                if self._capture_future and self._capture_future.done():
                    self._capture_future = None
            # #region agent log
            _agent_log("A", "fingerprint_service.py:start_live_capture:exit", "live capture task exited", {
                "none_count": self._capture_none_count,
                "generation": my_generation,
                "active_generation": self._capture_generation,
                "seconds_running": (time.monotonic() - self._capture_started_at) if self._capture_started_at else None,
                "last_scan_age_s": (time.monotonic() - self._last_scan_monotonic) if self._last_scan_monotonic else None,
            })
            # #endregion
    
    def _live_capture_worker(self, generation: int = 0):
        """Worker function that runs in a thread to handle blocking live_capture"""
        exit_reason = "normal"
        try:
            logger.info(f"Live capture worker started (generation={generation})")
            
            if not self.conn:
                logger.error("Live capture worker: no connection")
                # #region agent log
                _agent_log("A", "fingerprint_service.py:_live_capture_worker", "no connection at worker start", {
                    "generation": generation,
                })
                # #endregion
                return
            
            # This is a blocking generator that yields attendance records
            for attendance in self.conn.live_capture():
                # Stop if flag cleared OR a newer capture generation took over
                if not self.is_capturing or self._capture_generation != generation:
                    exit_reason = "stop_flag"
                    break
                
                if attendance is None:
                    # #region agent log
                    self._capture_none_count += 1
                    if self._capture_none_count % 6 == 1:  # ~every ~60s with default 10s timeout
                        _agent_log("B", "fingerprint_service.py:_live_capture_worker", "capture heartbeat (None yield)", {
                            "none_count": self._capture_none_count,
                            "is_capturing": self.is_capturing,
                            "generation": generation,
                            "last_scan_age_s": (time.monotonic() - self._last_scan_monotonic) if self._last_scan_monotonic else None,
                        })
                    # #endregion
                    continue

                if attendance:
                    uid = attendance.user_id
                    now_ts = time.monotonic()
                    last_ts = self._last_scan_times.get(uid, 0)
                    if now_ts - last_ts < 3.0:  # 3-second cooldown per user at device level
                        logger.info(
                            f"Duplicate scan suppressed at device level: "
                            f"user_id={uid} ({now_ts - last_ts:.2f}s since last)"
                        )
                        # #region agent log
                        _agent_log("E", "fingerprint_service.py:_live_capture_worker", "device-level duplicate suppressed", {
                            "user_id": uid, "delta_s": round(now_ts - last_ts, 3),
                        })
                        # #endregion
                    else:
                        self._last_scan_times[uid] = now_ts
                        self._last_scan_monotonic = now_ts
                        logger.info(f"Finger detected: user_id={uid}, time={attendance.timestamp}")
                        # #region agent log
                        _agent_log("D", "fingerprint_service.py:_live_capture_worker", "finger detected", {
                            "user_id": uid, "timestamp": str(attendance.timestamp),
                            "punch": attendance.punch,
                        })
                        # #endregion
                    
                    # Emit event to WebSocket clients
                    if self.ws_manager and now_ts - last_ts >= 3.0 and self.event_loop:
                        event_data = {
                            "type": "finger_scanned",
                            "user_id": attendance.user_id,
                            "timestamp": attendance.timestamp.isoformat(),
                            "punch_type": attendance.punch,
                            "punch_name": self.get_punch_name(attendance.punch)
                        }
                        
                        asyncio.run_coroutine_threadsafe(
                            self.emit_event(event_data),
                            self.event_loop
                        )
                    
                    time.sleep(0.1)
        
        except ZKNetworkError as e:
            exit_reason = f"ZKNetworkError:{e}"
            logger.error(f"Network error during live capture: {e}")
            # #region agent log
            _agent_log("A", "fingerprint_service.py:_live_capture_worker", "ZKNetworkError — scheduling reconnect", {
                "error": str(e),
            })
            # #endregion
            if self.ws_manager and self.event_loop:
                asyncio.run_coroutine_threadsafe(
                    self.emit_event({
                        "type": "device_disconnected",
                        "error": str(e)
                    }),
                    self.event_loop
                )
                # Auto-recover device session
                asyncio.run_coroutine_threadsafe(
                    self._auto_reconnect(),
                    self.event_loop
                )
        
        except Exception as e:
            exit_reason = f"{type(e).__name__}:{e}"
            logger.error(f"Error in live capture: {e}")
            # #region agent log
            _agent_log("A", "fingerprint_service.py:_live_capture_worker", "non-network capture error — NO auto-reconnect", {
                "error": str(e), "error_type": type(e).__name__,
            })
            # #endregion
            if self.ws_manager and self.event_loop:
                asyncio.run_coroutine_threadsafe(
                    self.emit_event({
                        "type": "capture_error",
                        "error": str(e)
                    }),
                    self.event_loop
                )
        
        finally:
            # Do not stomp a newer capture session started while this worker was exiting
            if self._capture_generation == generation:
                self.is_capturing = False
            logger.info(f"Live capture stopped (generation={generation}, exit={exit_reason})")
            # #region agent log
            _agent_log("A", "fingerprint_service.py:_live_capture_worker:finally", "live capture worker stopped", {
                "exit_reason": exit_reason,
                "generation": generation,
                "active_generation": self._capture_generation,
                "none_count": self._capture_none_count,
                "will_auto_reconnect": exit_reason.startswith("ZKNetworkError"),
            })
            # #endregion

    async def _auto_reconnect(self):
        """Attempt to reconnect and restart live capture after network blips."""
        if self._reconnect_in_progress:
            return
        self._reconnect_in_progress = True
        # #region agent log
        _agent_log("A", "fingerprint_service.py:_auto_reconnect", "auto-reconnect started", {})
        # #endregion
        try:
            for attempt in range(1, 6):
                wait_s = min(2 * attempt, 10)
                logger.info(f"Auto-reconnect attempt {attempt}/5 in {wait_s}s...")
                await asyncio.sleep(wait_s)
                try:
                    await self._teardown_session()
                    loop = asyncio.get_event_loop()
                    await loop.run_in_executor(None, self.connect)
                    self._restart_capture_background()
                    await self.emit_event({"type": "device_reconnected", "attempt": attempt})
                    logger.info("✓ Auto-reconnect succeeded")
                    # #region agent log
                    _agent_log("A", "fingerprint_service.py:_auto_reconnect", "auto-reconnect succeeded", {
                        "attempt": attempt,
                    })
                    # #endregion
                    return
                except Exception as e:
                    logger.warning(f"Auto-reconnect attempt {attempt} failed: {e}")
                    # #region agent log
                    _agent_log("A", "fingerprint_service.py:_auto_reconnect", "auto-reconnect attempt failed", {
                        "attempt": attempt, "error": str(e),
                    })
                    # #endregion
            logger.error("Auto-reconnect failed after 5 attempts")
            # #region agent log
            _agent_log("A", "fingerprint_service.py:_auto_reconnect", "auto-reconnect exhausted", {})
            # #endregion
        finally:
            self._reconnect_in_progress = False
    
    def stop_live_capture(self):
        """Stop live capture mode (signal only; use stop_capture() to wait)."""
        self.is_capturing = False
        if self.conn:
            try:
                # Proper cancel for pyzk live_capture generator
                self.conn.end_live_capture = True
            except Exception as e:
                logger.warning(f"Could not set end_live_capture: {e}")
        logger.info("Stopping live capture...")
    
    async def start_capture(self):
        """Start attendance capture (alias for start_live_capture)"""
        logger.info("Starting attendance capture...")
        await self.start_live_capture()
    
    async def stop_capture(self):
        """Stop attendance capture and wait for the worker to exit."""
        logger.info("Stopping attendance capture...")
        self.stop_live_capture()
        await self._wait_for_capture_stop()
        await asyncio.sleep(0.3)
    
    @staticmethod
    def get_punch_name(punch_code: int) -> str:
        """Convert punch code to readable name"""
        punch_types = {
            0: "check_in",
            1: "check_out",
            2: "break_out",
            3: "break_in",
            4: "ot_in",
            5: "ot_out"
        }
        return punch_types.get(punch_code, "unknown")
    
    async def emit_event(self, event: Dict):
        """Emit event to WebSocket clients"""
        if self.ws_manager:
            try:
                await self.ws_manager.broadcast(event)
            except Exception as e:
                logger.error(f"Error emitting event: {e}")
