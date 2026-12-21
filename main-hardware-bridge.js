/**
 * BBK Gym Hardware Bridge - Main Process
 * Electron app that connects hardware devices with cloud dashboard
 */

const { app, BrowserWindow, Menu, ipcMain, screen, Notification, dialog, shell } = require('electron');
const path = require('path');
const { spawn, exec } = require('child_process');
const WebSocket = require('ws');
const fs = require('fs');
const log = require('electron-log');
const net = require('net');
const https = require('https');
const http = require('http');
const mediaCache = require('./media-cache');

// Custom scheme for locally cached member-screen media (must be registered before app is ready)
mediaCache.registerScheme();

// Read-only files shipped with the app (bridge EXE, default config)
const BUNDLED_DIR = app.isPackaged ? process.resourcesPath : __dirname;

// Editable config.json, logs and TUNNEL_URL.txt live next to the EXE when packaged
function resolveDataDir() {
  if (!app.isPackaged) return __dirname;
  const exeDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
  try {
    fs.mkdirSync(path.join(exeDir, 'logs'), { recursive: true });
    fs.accessSync(exeDir, fs.constants.W_OK);
    return exeDir;
  } catch (e) {
    return app.getPath('userData');
  }
}
const DATA_DIR = resolveDataDir();

if (app.isPackaged && !process.env.CLOUDFLARED_BIN) {
  // Binaries cannot be spawned from inside app.asar
  process.env.CLOUDFLARED_BIN = path.join(
    process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'cloudflared', 'bin', 'cloudflared.exe'
  );
}

// Cloudflared is optional - only needed for cloud tunnel
let Tunnel = null;
function loadCloudflared() {
  try {
    const cloudflared = require('cloudflared');
    Tunnel = cloudflared.Tunnel;
    return true;
  } catch (e) {
    log.warn('Cloudflared not installed - tunnel feature disabled');
    Tunnel = null;
    return false;
  }
}
loadCloudflared();

// #region agent log
const AGENT_DEBUG_INGEST = 'http://127.0.0.1:7318/ingest/f1d93188-89af-4d6b-a228-e7bfdac3e8c5';
function agentLog(hypothesisId, location, message, data = {}) {
  try {
    fetch(AGENT_DEBUG_INGEST, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Debug-Session-Id': 'cf4281' },
      body: JSON.stringify({
        sessionId: 'cf4281',
        hypothesisId,
        location,
        message,
        data,
        timestamp: Date.now(),
      }),
    }).catch(() => {});
  } catch (_) { /* ignore */ }
}
let captureWatchdogTimer = null;
let _lastCaptureRestartAt = 0;
function startCaptureWatchdog() {
  if (captureWatchdogTimer) return;
  const port = () => (config.python_bridge && config.python_bridge.port) || 8000;
  captureWatchdogTimer = setInterval(async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${port()}/fingerprint/capture/status`, { timeout: 4000 });
      const body = await res.json().catch(() => ({}));
      agentLog('A', 'main-hardware-bridge.js:captureWatchdog', 'capture status poll', {
        httpOk: !!res.ok,
        is_capturing: body.is_capturing,
        is_connected: body.is_connected,
        success: body.success,
      });
      // Connected but not capturing = dead capture loop (restart so enroll/attendance keep working)
      if (body.is_connected && body.is_capturing === false) {
        agentLog('A', 'main-hardware-bridge.js:captureWatchdog', 'CONNECTED_BUT_NOT_CAPTURING', body);
        const now = Date.now();
        if (now - _lastCaptureRestartAt > 15000) {
          _lastCaptureRestartAt = now;
          log.warn('Capture watchdog: restarting live capture...');
          fetch(`http://127.0.0.1:${port()}/fingerprint/capture/start`, { method: 'POST' })
            .then(r => r.json().catch(() => ({})))
            .then(data => log.info('Capture watchdog restart result:', data))
            .catch(err => log.error('Capture watchdog restart failed:', err));
        }
      }
    } catch (err) {
      agentLog('A', 'main-hardware-bridge.js:captureWatchdog', 'capture status poll failed', {
        error: String(err && err.message ? err.message : err),
      });
    }
  }, 20000);
}
// #endregion

// Configure logging
log.transports.file.resolvePathFn = () => path.join(DATA_DIR, 'logs', 'electron.log');
log.info('BBK Hardware Bridge starting...');

// Windows
let employeeWindow = null;
let memberWindow = null;

// Python bridge
let pythonProcess = null;
let isQuitting = false;
let cleanupDone = false;
let pythonWs = null;
let reconnectAttempts = 0;
const MAX_RECONNECT_ATTEMPTS = 10;

// Cloudflare Tunnel
let cloudflaredProcess = null;
let tunnelUrl = null;

// Configuration
let config = {};

// Event queue for offline mode
const eventQueue = [];

// Per-user scan cooldown to prevent duplicate attendance records
// Tracks: user_id (string) -> last processed timestamp (ms)
const recentScans = new Map();
const SCAN_COOLDOWN_MS = 5000; // 5 seconds between scans per user

/**
 * Simple fetch wrapper using native http/https
 */
function fetch(url, options = {}) {
  return new Promise((resolve, reject) => {
    const method = (options.method || 'GET').toUpperCase();
    const urlObj = new URL(url);
    const protocol = urlObj.protocol === 'https:' ? https : http;
    const req = protocol.request(
      {
        hostname: urlObj.hostname,
        port: urlObj.port,
        path: urlObj.pathname + urlObj.search,
        method,
        headers: options.headers || {},
        timeout: options.timeout || 15000
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            statusText: res.statusMessage,
            json: () => {
              try { return Promise.resolve(JSON.parse(data || '{}')); }
              catch (e) { return Promise.reject(e); }
            },
            text: () => Promise.resolve(data)
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timeout'));
    });
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

/**
 * Load configuration from config.json
 */
function loadConfig() {
  try {
    const configPath = path.join(DATA_DIR, 'config.json');
    const bundledConfigPath = path.join(BUNDLED_DIR, 'config.json');
    if (app.isPackaged && !fs.existsSync(configPath)) {
      fs.copyFileSync(bundledConfigPath, configPath);
      log.info(`Created editable config at ${configPath}`);
    }
    // Notepad may save with a UTF-8 BOM, which both JSON.parse and the bridge reject
    const configData = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
    config = JSON.parse(configData);
    // The bridge EXE reads config.json from the folder above python-bridge/
    if (app.isPackaged && configPath !== bundledConfigPath) {
      try {
        fs.writeFileSync(bundledConfigPath, configData);
      } catch (e) {
        log.warn(`Could not pass config to bridge (${bundledConfigPath}): ${e.message}`);
      }
    }
    log.info(`Configuration loaded from ${configPath}`);
    return config;
  } catch (error) {
    log.error('Failed to load config.json:', error);
    // Use defaults
    config = {
      screens: {
        employee: {
          url: 'https://bbkdashboard.vercel.app/',
          display_index: 0,
          dev_tools: false
        },
        member: {
          url: 'https://bbkdashboard.vercel.app/member-screen',
          display_index: 1,
          fullscreen: true,
          kiosk_mode: true
        }
      },
      hardware: {
        fingerprint: {
          ip: '192.168.1.201',
          port: 4370,
          timeout: 5
        },
        doorlock: {
          port: 'COM7',
          baudrate: 9600,
          open_duration: 5000
        }
      },
      python_bridge: {
        enabled: true,
        port: 8000,
        auto_start: true,
        executable: 'BBK-Bridge.exe'
      },
      ui: {
        popup_duration: 5000,
        sound_enabled: true
      }
    };
    return config;
  }
}

/**
 * Create Employee Screen (Admin Dashboard)
 */
function createEmployeeWindow() {
  const displays = screen.getAllDisplays();
  const displayIndex = config.screens.employee.display_index || 0;
  const targetDisplay = displays[displayIndex] || displays[0];
  
  employeeWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    x: targetDisplay.bounds.x,
    y: targetDisplay.bounds.y,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'renderer', 'employee-preload.js')
    },
    icon: path.join(__dirname, 'resources', 'icon.ico'),
    title: 'BBK Gym - Employee Dashboard',
    backgroundColor: '#0f172a'
  });

  employeeWindow.loadURL(config.screens.employee.url);

  employeeWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
    log.error(`Employee window failed to load: ${errorCode} ${errorDescription} (${validatedURL})`);
    dialog.showMessageBox(employeeWindow, {
      type: 'error',
      title: 'Dashboard Failed to Load',
      message: 'Could not load the cloud dashboard.',
      detail: `${errorDescription}\n\nURL: ${validatedURL}\n\nCheck your internet connection and try again.`,
      buttons: ['Reload', 'Close'],
      defaultId: 0
    }).then(({ response }) => {
      if (response === 0) employeeWindow.loadURL(config.screens.employee.url);
    });
  });

  employeeWindow.webContents.on('did-finish-load', () => {
    log.info('Employee dashboard loaded successfully');
  });

  if (config.screens.employee.dev_tools) {
    employeeWindow.webContents.openDevTools();
  }

  employeeWindow.on('closed', () => {
    employeeWindow = null;
  });
  
  log.info(`Employee window created on display ${displayIndex}`);
}

/**
 * Create Member Screen (Kiosk Display)
 */
function createMemberWindow() {
  const displays = screen.getAllDisplays();
  const displayIndex = config.screens.member.display_index || 1;
  
  // Check if we have a second display
  if (displays.length < displayIndex + 1) {
    log.warn(`Display ${displayIndex} not found. Member screen will not be created.`);
    return;
  }
  
  const targetDisplay = displays[displayIndex];
  
  memberWindow = new BrowserWindow({
    width: targetDisplay.bounds.width,
    height: targetDisplay.bounds.height,
    x: targetDisplay.bounds.x,
    y: targetDisplay.bounds.y,
    fullscreen: config.screens.member.fullscreen,
    kiosk: config.screens.member.kiosk_mode,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'renderer', 'member-preload.js')
    },
    icon: path.join(__dirname, 'resources', 'icon.ico'),
    title: 'BBK Gym - Member Kiosk',
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    frame: !config.screens.member.kiosk_mode
  });

  memberWindow.loadURL(config.screens.member.url);

  // Allow Escape to exit kiosk mode
  if (config.screens.member.kiosk_mode) {
    memberWindow.webContents.on('before-input-event', (event, input) => {
      if (input.key === 'Escape' && input.type === 'keyDown') {
        memberWindow.setKiosk(false);
        memberWindow.setFullScreen(false);
        log.info('Kiosk mode exited via Escape key');
      }
    });
  }

  memberWindow.on('closed', () => {
    memberWindow = null;
  });
  
  log.info(`Member window created on display ${displayIndex}`);
}

/**
 * Check if port is available
 */
function isPortAvailable(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close();
      resolve(true);
    });
    server.listen(port, '0.0.0.0');
  });
}

/**
 * Kill any existing BBK-Bridge processes
 */
function killExistingBridge() {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      exec('taskkill /F /IM BBK-Bridge.exe', (error) => {
        // Ignore error if process not found
        setTimeout(resolve, 1000); // Wait 1s for cleanup
      });
    } else {
      exec('pkill -9 BBK-Bridge', (error) => {
        setTimeout(resolve, 1000);
      });
    }
  });
}

/**
 * Resolve path to BBK-Bridge.exe (required for delivery packages)
 */
function resolveBridgeExePath() {
  const configured = (config.python_bridge && config.python_bridge.executable) || 'BBK-Bridge.exe';
  // Absolute path already
  if (path.isAbsolute(configured)) {
    return configured;
  }
  // Prefer python-bridge/<name>
  const inBridgeDir = path.join(BUNDLED_DIR, 'python-bridge', path.basename(configured));
  if (fs.existsSync(inBridgeDir)) {
    return inBridgeDir;
  }
  // Fallback: treat as relative to app root
  return path.join(BUNDLED_DIR, configured);
}

/**
 * True if local bridge /health responds
 */
function isBridgeHealthy(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/health`, { timeout: 2000 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function startPythonBridge() {
  if (!config.python_bridge.enabled || !config.python_bridge.auto_start) {
    log.info('Python bridge disabled in config');
    return;
  }
  
  try {
    log.info('Starting Python bridge service...');
    
    const port = config.python_bridge.port || 8000;

    // If START.bat (or another launcher) already started a healthy EXE, reuse it
    const alreadyHealthy = await isBridgeHealthy(port);
    if (alreadyHealthy) {
      log.info(`Bridge already healthy on port ${port} — skipping spawn`);
      // #region agent log
      agentLog('A', 'main-hardware-bridge.js:startPythonBridge', 'reusing already-healthy bridge', { port });
      // #endregion
      setTimeout(async () => {
        await connectToPythonBridge();
        startCaptureWatchdog();
        const shouldStartTunnel = config.screens.employee.url.includes('vercel.app') || config.cloudflare?.enabled;
        if (shouldStartTunnel) {
          await startCloudflareTunnel();
        }
        setTimeout(() => maybePromptHardwareRetry(null), 8000);
      }, 500);
      return;
    }

    const portAvailable = await isPortAvailable(port);
    
    if (!portAvailable) {
      log.warn(`Port ${port} is in use but not healthy — restarting bridge...`);
      await killExistingBridge();
      
      await new Promise(resolve => setTimeout(resolve, 2000));
      const stillBusy = !(await isPortAvailable(port));
      if (stillBusy) {
        log.error(`Port ${port} still in use after cleanup. Cannot start bridge.`);
        return;
      }
    }
    
    const workingDir = path.join(BUNDLED_DIR, 'python-bridge');
    const debugSourceMarker = path.join(workingDir, '.debug-source');
    const usePythonSource = process.env.BBK_BRIDGE_SOURCE === '1' || fs.existsSync(debugSourceMarker);
    const exePath = resolveBridgeExePath();
    const mainPy = path.join(workingDir, 'main.py');

    let spawnCmd;
    let spawnArgs;
    if (usePythonSource && fs.existsSync(mainPy)) {
      spawnCmd = process.env.BBK_PYTHON || 'python';
      spawnArgs = [mainPy];
      log.info(`DEBUG: launching bridge from Python source: ${spawnCmd} ${mainPy}`);
      agentLog('A', 'main-hardware-bridge.js:startPythonBridge', 'spawning python source bridge', {
        spawnCmd, mainPy,
      });
    } else if (fs.existsSync(exePath)) {
      spawnCmd = exePath;
      spawnArgs = [];
      log.info(`Launching bridge EXE: ${exePath}`);
    } else if (fs.existsSync(mainPy)) {
      spawnCmd = process.env.BBK_PYTHON || 'python';
      spawnArgs = [mainPy];
      log.warn(`BBK-Bridge.exe missing — falling back to Python source: ${mainPy}`);
    } else {
      log.error(`BBK-Bridge.exe not found at: ${exePath}`);
      log.error('Delivery packages require python-bridge/BBK-Bridge.exe');
      return;
    }
    
    // Spawn standalone EXE (no Python install needed) or python source for debug
    pythonProcess = spawn(spawnCmd, spawnArgs, {
      cwd: workingDir,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });

    pythonProcess.on('error', (err) => {
      log.error(`Failed to spawn bridge (${spawnCmd}): ${err.message}`);
      pythonProcess = null;
    });
    
    pythonProcess.stdout.on('data', (data) => {
      log.info(`[Python]: ${data.toString().trim()}`);
    });
    
    pythonProcess.stderr.on('data', (data) => {
      log.error(`[Python Error]: ${data.toString().trim()}`);
    });
    
    pythonProcess.on('close', (code) => {
      log.warn(`Python bridge process exited with code ${code}`);
      pythonProcess = null;
      
      // Auto-restart on crash
      if (!isQuitting && code !== 0 && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        log.info(`Attempting to restart Python bridge (attempt ${reconnectAttempts})...`);
        setTimeout(startPythonBridge, 5000);
      }
    });
    
    // Wait until healthy (fingerprint connect can take several seconds), then WS
    setTimeout(async () => {
      let healthy = false;
      for (let i = 0; i < 20; i++) {
        healthy = await isBridgeHealthy(port);
        if (healthy) break;
        await new Promise(r => setTimeout(r, 1000));
      }
      if (!healthy) {
        log.error('Bridge did not become healthy within timeout');
      } else {
        // After bridge is up, hardware may still be connecting in background —
        // wait a bit then offer Try Again if devices are offline.
        setTimeout(() => maybePromptHardwareRetry(null), 8000);
        startCaptureWatchdog();
      }
      await connectToPythonBridge();
      const shouldStartTunnel = config.screens.employee.url.includes('vercel.app') || config.cloudflare?.enabled;
      log.info(`Tunnel check: vercel=${config.screens.employee.url.includes('vercel.app')}, cloudflare.enabled=${config.cloudflare?.enabled}, shouldStart=${shouldStartTunnel}`);
      if (shouldStartTunnel) {
        await startCloudflareTunnel();
      } else {
        log.warn('Cloudflare tunnel disabled - running in local-only mode');
      }
    }, 1000);
    
  } catch (error) {
    log.error('Failed to start Python bridge:', error);
  }
}

/**
 * Start Cloudflare Tunnel to expose local bridge to cloud
 * Uses authenticated tunnel for PERMANENT static URL
 */
async function startCloudflareTunnel() {
  try {
    // Re-try loading module (may have been installed after first require)
    if (!Tunnel) {
      loadCloudflared();
    }
    if (!Tunnel) {
      log.warn('Cloudflare tunnel skipped - cloudflared module not installed');
      log.warn('Local Electron hardware (fingerprint enroll / door) still works via IPC.');
      return;
    }
    
    log.info('Starting Cloudflare tunnel...');
    
    const port = config.python_bridge.port || 8000;
    const tunnelToken = config.cloudflare?.tunnel_token;
    
    let tunnel;
    
    if (tunnelToken) {
      // Use authenticated tunnel with token (PERMANENT URL)
      log.info('Using authenticated Cloudflare tunnel with token...');
      tunnel = Tunnel.withToken(tunnelToken);
    } else {
      // Use quick tunnel (URL changes on restart - not recommended)
      log.warn('No tunnel token configured! URL will change on restart!');
      tunnel = Tunnel.quick(`http://localhost:${port}`);
    }
    
    cloudflaredProcess = tunnel;
    
    // Wait for tunnel URL
    tunnel.once('url', (url) => {
      tunnelUrl = url;
      const isStatic = !!tunnelToken;
      
      log.info(`Cloudflare tunnel established: ${tunnelUrl}`);
      
      if (Notification.isSupported()) {
        new Notification({
          title: isStatic ? 'BBK Bridge - Tunnel Active' : 'BBK Bridge - Temporary Tunnel',
          body: tunnelUrl,
          timeoutType: 'never'
        }).show();
      }
      
      try {
        const urlFile = path.join(DATA_DIR, 'TUNNEL_URL.txt');
        fs.writeFileSync(
          urlFile,
          `Cloudflare Tunnel URL:\n${tunnelUrl}\n\nNEXT_PUBLIC_BRIDGE_URL=${tunnelUrl.replace('https://', '')}\n`
        );
      } catch (e) {
        log.warn(`Could not write TUNNEL_URL.txt: ${e.message}`);
      }
      
      broadcastToWindows('tunnel-connected', { url: tunnelUrl, type: 'cloudflare', isStatic });
    });
    
    tunnel.once('connected', (connection) => {
      log.info(`Tunnel connected: ${connection.location} (${connection.ip})`);
    });
    
    tunnel.on('exit', (code) => {
      log.warn(`Cloudflare tunnel process exited with code ${code}`);
      cloudflaredProcess = null;
      tunnelUrl = null;
    });
    
    tunnel.on('error', (error) => {
      log.error('Cloudflare tunnel error:', error);
    });
    
  } catch (error) {
    log.error('Failed to start Cloudflare tunnel (non-fatal):', error);
  }
}

/**
 * Stop Cloudflare tunnel
 */
async function stopCloudflareTunnel() {
  if (cloudflaredProcess) {
    try {
      cloudflaredProcess.stop();
      log.info('Cloudflare tunnel stopped');
      cloudflaredProcess = null;
      tunnelUrl = null;
    } catch (error) {
      log.error('Error stopping Cloudflare tunnel:', error);
    }
  }
}

/**
 * Connect to Python bridge via WebSocket
 */
function connectToPythonBridge() {
  const wsUrl = `ws://localhost:${config.python_bridge.port}/ws/events`;
  
  log.info(`Connecting to Python bridge at ${wsUrl}...`);
  
  try {
    pythonWs = new WebSocket(wsUrl);
    
    pythonWs.on('open', () => {
      log.info('Connected to Python bridge WebSocket');
      reconnectAttempts = 0;
      
      // Send queued events
      flushEventQueue();
      
      // Notify windows
      broadcastToWindows('python-bridge-connected', { status: 'connected' });
    });
    
    pythonWs.on('message', (data) => {
      try {
        const event = JSON.parse(data);
        handlePythonEvent(event);
      } catch (error) {
        log.error('Error parsing Python event:', error);
      }
    });
    
    pythonWs.on('error', (error) => {
      log.error('Python bridge WebSocket error:', error);
    });
    
    pythonWs.on('close', () => {
      log.warn('Python bridge WebSocket closed');
      pythonWs = null;
      
      // Attempt reconnection
      if (!isQuitting && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
        reconnectAttempts++;
        log.info(`Reconnecting to Python bridge (attempt ${reconnectAttempts})...`);
        setTimeout(connectToPythonBridge, 2000 * reconnectAttempts);
      }
      
      broadcastToWindows('python-bridge-disconnected', { status: 'disconnected' });
    });
    
  } catch (error) {
    log.error('Failed to connect to Python bridge:', error);
  }
}

/**
 * Handle events from Python bridge
 */
/** Normalize enrollment map keys so string/number user_id always match */
function enrollKey(userId) {
  const n = Number(userId);
  return Number.isFinite(n) ? n : String(userId);
}

function resolvePendingEnrollment(userId, result) {
  const key = enrollKey(userId);
  const pending = pendingEnrollments.get(key);
  if (!pending) return false;
  clearTimeout(pending.timeout);
  pendingEnrollments.delete(key);
  if (pending.request_id != null) {
    pendingEnrollmentByRequest.delete(String(pending.request_id));
  }
  if (result && result.success) {
    pending.resolve(result);
  } else {
    pending.reject(new Error((result && result.error) || 'Enrollment failed'));
  }
  return true;
}

async function handlePythonEvent(event) {
  log.info('Python event received:', event);

  // WS command replies (enroll etc.) — resolve IPC promises by request_id
  if (event.type === 'response') {
    const reqId = event.request_id != null ? String(event.request_id) : null;
    if (reqId && pendingEnrollmentByRequest.has(reqId)) {
      const key = pendingEnrollmentByRequest.get(reqId);
      const data = event.data || {};
      // #region agent log
      agentLog('C', 'main-hardware-bridge.js:response', 'enroll WS response', {
        request_id: reqId, key, success: !!data.success, error: data.error,
      });
      // #endregion
      resolvePendingEnrollment(key, data);
      return;
    }
    log.info('Python response (no pending waiter):', event.request_id, event.data);
    return;
  }
  
  switch (event.type) {
    case 'finger_scanned':
      await handleFingerScanned(event);
      break;
    
    case 'enrollment_started':
      broadcastToWindows('enrollment-started', event);
      break;
    
    case 'enrollment_complete':
      broadcastToWindows('enrollment-complete', event);
      showNotification('Enrollment Complete', `User ${event.user_id} enrolled successfully`);
      
      // #region agent log
      agentLog('C', 'main-hardware-bridge.js:enrollment_complete', 'enrollment_complete event', {
        user_id: event.user_id,
        user_id_type: typeof event.user_id,
        pendingHas: pendingEnrollments.has(enrollKey(event.user_id)),
        pendingKeys: Array.from(pendingEnrollments.keys()).map(k => ({ k, t: typeof k })),
      });
      // #endregion
      resolvePendingEnrollment(event.user_id, {
        success: true,
        message: 'Fingerprint enrolled successfully',
        user_id: event.user_id,
        finger_id: event.finger_id,
        template: 'DEVICE_ENROLLED'
      });
      log.info(`Resolved enrollment promise for user ${event.user_id}`);
      break;
    
    case 'enrollment_error':
      broadcastToWindows('enrollment-error', event);
      showNotification('Enrollment Failed', event.error, 'error');
      
      // #region agent log
      agentLog('C', 'main-hardware-bridge.js:enrollment_error', 'enrollment_error event', {
        user_id: event.user_id, error: event.error,
        pendingHas: pendingEnrollments.has(enrollKey(event.user_id)),
      });
      // #endregion
      resolvePendingEnrollment(event.user_id, {
        success: false,
        error: event.error || 'Enrollment failed',
      });
      log.info(`Rejected enrollment promise for user ${event.user_id}`);
      break;
    
    case 'device_disconnected':
      showNotification('Device Disconnected', 'Fingerprint device lost connection', 'error');
      broadcastToWindows('device-disconnected', event);
      break;

    case 'device_reconnected':
      showNotification('Device Reconnected', 'Fingerprint device connection restored');
      broadcastToWindows('device-reconnected', event);
      break;

    case 'hardware_status':
      broadcastToWindows('hardware-status', event);
      maybePromptHardwareRetry(event);
      break;
    
    default:
      log.warn('Unknown event type:', event.type);
  }
}

/**
 * POST /hardware/retry — reconnect fingerprint + door without crashing if offline
 */
async function retryHardwareConnection() {
  const port = (config.python_bridge && config.python_bridge.port) || 8000;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hardware/retry`, {
      method: 'POST',
      timeout: 90000
    });
    const data = await res.json();
    log.info('Hardware retry result:', data);
    return data;
  } catch (err) {
    log.error('Hardware retry failed:', err);
    return { success: false, error: err.message };
  }
}

async function getHardwareStatusFromBridge() {
  const port = (config.python_bridge && config.python_bridge.port) || 8000;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/hardware/status`, { timeout: 5000 });
    return await res.json();
  } catch (err) {
    log.warn('Could not get hardware status:', err.message);
    return null;
  }
}

let _hardwarePromptOpen = false;

/**
 * Show Try Again dialog when fingerprint / door are offline
 */
async function maybePromptHardwareRetry(statusEvent, { force = false } = {}) {
  if (_hardwarePromptOpen) return;

  // Prefer explicit status event; otherwise poll bridge
  let fpOk = statusEvent && statusEvent.fingerprint && statusEvent.fingerprint.connected;
  let doorOk = statusEvent && statusEvent.doorlock && statusEvent.doorlock.connected;

  if (!statusEvent) {
    const status = await getHardwareStatusFromBridge();
    if (!status) return;
    fpOk = !!(status.fingerprint && status.fingerprint.connected);
    doorOk = !!(status.doorlock && status.doorlock.connected);
  }

  if (fpOk && doorOk) {
    if (force) {
      showNotification('Hardware Ready', 'Fingerprint and door lock are connected');
    }
    return;
  }

  const missing = [];
  if (!fpOk) missing.push('• Fingerprint device (check IP in config.json)');
  if (!doorOk) missing.push('• Door lock (check COM port in config.json)');

  _hardwarePromptOpen = true;
  try {
    const parent = employeeWindow && !employeeWindow.isDestroyed() ? employeeWindow : null;
    const { response } = await dialog.showMessageBox(parent, {
      type: 'warning',
      title: 'Hardware Not Connected',
      message: 'Some hardware could not be connected.',
      detail:
        missing.join('\n') +
        '\n\nThe app will keep running. Fix the device / cable / IP / COM port, then click Try Again.\n\nYou can also use menu: Hardware → Try Again (Ctrl+R)',
      buttons: ['Try Again', 'Continue Anyway'],
      defaultId: 0,
      cancelId: 1,
      noLink: true
    });

    if (response === 0) {
      showNotification('Retrying Hardware', 'Connecting to fingerprint and door lock…');
      const result = await retryHardwareConnection();
      const fp = result && result.fingerprint && result.fingerprint.connected;
      const door = result && result.doorlock && result.doorlock.connected;
      if (fp && door) {
        showNotification('Hardware Ready', 'Fingerprint and door lock connected');
      } else if (fp || door) {
        showNotification(
          'Partial Connect',
          `Fingerprint: ${fp ? 'OK' : 'offline'} | Door: ${door ? 'OK' : 'offline'}`
        );
        // Offer another try
        setTimeout(() => maybePromptHardwareRetry(null, { force: true }), 500);
      } else {
        showNotification('Still Offline', 'Could not connect. Check devices and try again.', 'error');
        setTimeout(() => maybePromptHardwareRetry(null, { force: true }), 500);
      }
    }
  } finally {
    _hardwarePromptOpen = false;
  }
}

/**
 * Handle finger scan event
 */
async function handleFingerScanned(data) {
  const { user_id, timestamp, punch_type } = data;

  // Deduplicate rapid scans from the same user (device often sends duplicates)
  const now = Date.now();
  const lastScan = recentScans.get(String(user_id));
  if (lastScan && (now - lastScan) < SCAN_COOLDOWN_MS) {
    log.info(`Duplicate scan suppressed for user_id=${user_id} (${now - lastScan}ms since last scan)`);
    // #region agent log
    agentLog('E', 'main-hardware-bridge.js:handleFingerScanned', 'electron duplicate suppressed', {
      user_id, delta_ms: now - lastScan, cooldown_ms: SCAN_COOLDOWN_MS,
    });
    // #endregion
    return;
  }
  recentScans.set(String(user_id), now);
  // Clean up stale entries to avoid memory growth
  for (const [id, ts] of recentScans.entries()) {
    if (now - ts > SCAN_COOLDOWN_MS) recentScans.delete(id);
  }

  log.info(`Finger scanned: user_id=${user_id}, punch_type=${punch_type}`);
  // #region agent log
  agentLog('D', 'main-hardware-bridge.js:handleFingerScanned', 'finger_scanned received', {
    user_id, punch_type, timestamp, user_id_type: typeof user_id,
  });
  // #endregion
  
  try {
    // user_id from fingerprint device is the register_id in members table.
    // Employee device_user_id = user.id + 10000 (>= 10001), member Regi_numbers are smaller.
    const isEmployee = user_id >= 10001;

    if (isEmployee) {
      await handleEmployeeScan(user_id, timestamp);
    } else {
      // user_id from fingerprint device is the register_id in members table
      // Search by register_id and get full member data with activations in ONE call
      const apiUrl = config.cloud?.base_url || 'https://bbkdashboard.vercel.app';
      const searchUrl = `${apiUrl}/api/members/search?register_id=${user_id}`;
      log.info(`Searching for member with register_id ${user_id} at: ${searchUrl}`);

      const searchResponse = await fetch(searchUrl);

      log.info(`Search response status: ${searchResponse.status}`);

      if (!searchResponse.ok) {
        const errorText = await searchResponse.text();
        log.error(`Failed to search member by register_id ${user_id}: ${searchResponse.status} - ${errorText}`);
        // #region agent log
        agentLog('D', 'main-hardware-bridge.js:handleFingerScanned', 'member search failed', {
          user_id, status: searchResponse.status, errorText: String(errorText).slice(0, 200),
        });
        // #endregion
        // Server/lookup error — NOT proof the finger is unknown. Tell staff, record separately.
        showUnknownFingerprintPopup(user_id, timestamp, 'lookup_failed');
        reportScanEvent({ status: 'lookup_failed', device_user_id: user_id, timestamp });
        return;
      }

      const searchResult = await searchResponse.json();
      log.info(`Search result:`, JSON.stringify(searchResult, null, 2));

      if (!searchResult.success || !searchResult.data || searchResult.data.length === 0) {
        log.error(`No member found with register_id ${user_id}`);
        // #region agent log
        agentLog('D', 'main-hardware-bridge.js:handleFingerScanned', 'member not found for register_id', {
          user_id,
        });
        // #endregion
        showUnknownFingerprintPopup(user_id, timestamp, 'unmatched');
        reportScanEvent({ status: 'unmatched', device_user_id: user_id, timestamp });
        return;
      }

      const fullMember = searchResult.data[0];
      const memberId = fullMember.id;
      log.info(`Found member ID: ${memberId} for register_id: ${user_id}`);

      // Process member validation and access control
      await processValidMember(fullMember, user_id, timestamp);

      // Finger matched a member => it works. Let the webapp mark fingerprint_enrolled in DB.
      reportScanEvent({
        status: 'matched',
        device_user_id: user_id,
        member_id: Number(memberId),
        timestamp,
      });
    }

  } catch (error) {
    log.error('Error handling finger scan:', error);
    // #region agent log
    agentLog('D', 'main-hardware-bridge.js:handleFingerScanned', 'handleFingerScanned exception', {
      user_id, error: String(error && error.message ? error.message : error),
    });
    // #endregion
    // Don't fail silently — show staff something on the gym screens too
    showUnknownFingerprintPopup(user_id, timestamp, 'lookup_failed');
    reportScanEvent({ status: 'lookup_failed', device_user_id: user_id, timestamp });
    showNotification('Error', 'Failed to process attendance', 'error');
  }
}

/**
 * Popup + notification for a finger ID the system cannot resolve to a member.
 * kind: 'unmatched' (not registered) | 'lookup_failed' (server/network problem)
 */
function showUnknownFingerprintPopup(deviceUserId, timestamp, kind = 'unmatched') {
  const isUnmatched = kind === 'unmatched';
  const message = isUnmatched
    ? `Fingerprint ID ${deviceUserId} is not registered - see staff to update fingerprint`
    : `Could not verify fingerprint ID ${deviceUserId} - please scan again or see staff`;
  broadcastToWindows('show-member-popup', {
    user_id: null,
    register_id: deviceUserId,
    name: isUnmatched ? 'Unknown Fingerprint' : 'Verification Failed',
    phone: '',
    expiry_date: null,
    is_valid: false,
    message,
    timestamp,
  });
  setTimeout(() => broadcastToWindows('hide-member-popup'), 5000);
  showNotification(
    isUnmatched ? 'Unknown Fingerprint' : 'Verification Failed',
    message,
    'error'
  );
}

/**
 * Report a scan result to the webapp (fire-and-forget; never blocks the door).
 * unmatched      -> adds/bumps row in "Unmatched scans" list
 * matched        -> auto-marks members.fingerprint_enrolled = TRUE
 * lookup_failed  -> logged only (does not create unmatched rows)
 */
function reportScanEvent(payload) {
  const apiUrl = config.cloud?.base_url || 'https://bbkdashboard.vercel.app';
  const body = {
    gym_id: Number(config.gym_id) || 1,
    ...payload,
    device_user_id: Number(payload.device_user_id),
    timestamp: payload.timestamp ? String(payload.timestamp) : new Date().toISOString(),
  };
  (async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const res = await postJsonWithTimeout(`${apiUrl}/api/fingerprints/scan-event`, body);
      if (res.ok) {
        log.info(`scan-event ${body.status} reported for device_user_id=${body.device_user_id}`);
        return;
      }
      log.warn(`scan-event ${body.status} attempt ${attempt} failed:`, res.error || res.status);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 500 * attempt));
    }
    agentLog('D', 'main-hardware-bridge.js:reportScanEvent', 'scan-event report failed', {
      status: body.status, device_user_id: body.device_user_id,
    });
  })().catch((err) => log.error('reportScanEvent error:', err));
}

/**
 * Handle fingerprint scan from an employee (device_user_id >= 10001)
 */
async function handleEmployeeScan(deviceUserId, timestamp) {
  const userId = deviceUserId - 10000; // reverse the offset
  log.info(`Employee scan detected: device_user_id=${deviceUserId}, user_id=${userId}`);

  try {
    const apiUrl = config.cloud?.base_url || 'https://bbkdashboard.vercel.app';
    const empUrl = new URL(`${apiUrl}/api/employees/${userId}`);
    const protocol = empUrl.protocol === 'https:' ? https : http;

    // Fetch the employee record
    const employeeData = await new Promise((resolve, reject) => {
      const req = protocol.request({
        hostname: empUrl.hostname,
        port: empUrl.port || (empUrl.protocol === 'https:' ? 443 : 80),
        path: empUrl.pathname,
        method: 'GET',
        headers: { 'Content-Type': 'application/json' }
      }, (res) => {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => {
          try { resolve(JSON.parse(data)); } catch { resolve(null); }
        });
      });
      req.on('error', reject);
      req.end();
    });

    if (!employeeData || !employeeData.success || !employeeData.data) {
      log.warn(`Employee not found for user_id=${userId}`);
      showNotification('Access Denied', 'Employee not found', 'error');
      broadcastToWindows('show-member-popup', {
        name: 'Unknown Employee',
        is_valid: false,
        message: 'Access Denied - Employee not found',
        timestamp
      });
      return;
    }

    const emp = employeeData.data;

    if (!emp.door_access_enabled) {
      log.warn(`Employee ${emp.first_name} ${emp.last_name} does not have door access enabled`);
      showNotification('Access Denied', `${emp.first_name || emp.username} - Door access not enabled`, 'error');
      broadcastToWindows('show-member-popup', {
        name: `${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.username,
        is_valid: false,
        message: 'Access Denied - Door access not enabled',
        timestamp
      });
      setTimeout(() => broadcastToWindows('hide-member-popup'), 5000);
      return;
    }

    // Access granted — open door
    await openDoor();

    const name = `${emp.first_name || ''} ${emp.last_name || ''}`.trim() || emp.username;
    log.info(`Employee access granted for ${name}`);
    showNotification('Employee Access Granted', `Welcome, ${name}!`);

    // Mark employee attendance (fire-and-forget — don't block door popup)
    markEmployeeAttendance(userId).catch(err =>
      log.error('markEmployeeAttendance failed:', err)
    );

    broadcastToWindows('show-member-popup', {
      name,
      phone: emp.number || '',
      is_valid: true,
      message: 'Employee Access Granted',
      expiry_date: null,
      timestamp
    });
    setTimeout(() => broadcastToWindows('hide-member-popup'), 5000);

  } catch (error) {
    log.error('Error handling employee scan:', error);
    showNotification('Error', 'Failed to process employee access', 'error');
  }
}

/**
 * Prefer a registration with a still-valid activation; fall back to newest registration.
 */
function pickRegistrationForAttendance(registrations) {
  if (!registrations || registrations.length === 0) return null;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const withValid = registrations.find((r) => {
    const end = r.activation && r.activation.end_date;
    if (!end) return false;
    const endDate = new Date(end);
    endDate.setHours(0, 0, 0, 0);
    return endDate >= today;
  });
  return withValid || registrations[0];
}

/**
 * Process valid member and check access
 */
async function processValidMember(fullMember, registerId, timestamp) {
  const memberId = Number(fullMember.id);
  
  const registrations = fullMember.registration_gym_members || [];
  const registration = pickRegistrationForAttendance(registrations);
  
  // Get activation from the registration (contains end_date)
  const activation = registration?.activation || null;
  
  // Check if member has valid activation
  let isValid = false;
  let accessMessage = '';
  
  if (activation && activation.end_date) {
    const endDate = new Date(activation.end_date);
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    endDate.setHours(0, 0, 0, 0);
    
    isValid = endDate >= today;
    
    if (isValid) {
      accessMessage = 'Access Granted - Welcome!';
      log.info(`Member ${memberId} (register_id: ${registerId}) has valid access until ${activation.end_date}`);
      
      // Open door for valid members
      await openDoor();
    } else {
      accessMessage = 'Access Denied - Membership Expired';
      log.warn(`Member ${memberId} (register_id: ${registerId}) membership expired on ${activation.end_date}`);
    }
  } else {
    accessMessage = 'Access Denied - No Active Membership';
    log.warn(`Member ${memberId} (register_id: ${registerId}) has no activation record`);
  }
  
  // Mark attendance regardless of validity (for tracking)
  if (registration && registration.id) {
    await markAttendance(memberId, Number(registration.id));
  } else {
    log.error(`Skipping attendance mark: member ${memberId} has no registration_gym_members`);
    agentLog('D', 'main-hardware-bridge.js:processValidMember', 'attendance skipped — no registration', {
      memberId, registerId, registrationCount: registrations.length,
    });
  }
  
  // Prepare member data to display
  const memberData = {
    user_id: memberId,
    register_id: registerId,
    name: `${fullMember.fname} ${fullMember.lname}`,
    phone: fullMember.telephone_no,
    expiry_date: activation?.end_date || 'N/A',
    is_valid: isValid,
    message: accessMessage,
    timestamp
  };
  
  // Show popup on all screens (for both valid and expired)
  broadcastToWindows('show-member-popup', memberData);
  
  // Auto-close after 5 seconds
  setTimeout(() => {
    broadcastToWindows('hide-member-popup');
  }, 5000);
  
  // Show notification
  showNotification(
    isValid ? 'Access Granted' : 'Access Denied',
    `${memberData.name} - ${accessMessage}`,
    isValid ? 'info' : 'error'
  );
}

/**
 * POST JSON to cloud API with timeout. Resolves { ok, status, body } or { ok:false, error }.
 */
function postJsonWithTimeout(targetUrl, payload, timeoutMs = 12000) {
  return new Promise((resolve) => {
    try {
      const url = new URL(targetUrl);
      const protocol = url.protocol === 'https:' ? https : http;
      const postData = JSON.stringify(payload);
      const req = protocol.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData),
        },
        timeout: timeoutMs,
      }, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          let body = null;
          try { body = JSON.parse(data); } catch { body = { raw: data }; }
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body });
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, error: 'timeout' });
      });
      req.on('error', (error) => {
        resolve({ ok: false, error: String(error && error.message ? error.message : error) });
      });
      req.write(postData);
      req.end();
    } catch (error) {
      resolve({ ok: false, error: String(error && error.message ? error.message : error) });
    }
  });
}

/**
 * Mark attendance (check-in or check-out) with retries.
 */
async function markAttendance(memberId, registrationId, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  try {
    const apiUrl = config.cloud?.base_url || 'https://bbkdashboard.vercel.app';
    const attendanceUrl = `${apiUrl}/api/attendance/mark`;
    
    log.info(`Marking attendance for member ${memberId}, registration ${registrationId} (attempt ${attempt}/${MAX_ATTEMPTS})`);
    
    const response = await postJsonWithTimeout(attendanceUrl, {
      member_id: Number(memberId),
      registration_id: Number(registrationId),
    });

    if (!response.ok && !response.body) {
      log.error('Error marking attendance:', response.error);
      agentLog('D', 'main-hardware-bridge.js:markAttendance', 'attendance request error', {
        memberId, registrationId, attempt, error: response.error,
      });
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        return markAttendance(memberId, registrationId, attempt + 1);
      }
      return null;
    }

    const result = response.body || {};
    // already-completed is not a lost mark — treat as success for logging
    if (result.success || result.action === 'already-completed') {
      log.info(`Attendance marked: ${result.action || 'ok'} at ${new Date().toLocaleTimeString()}`);
      agentLog('D', 'main-hardware-bridge.js:markAttendance', 'attendance marked ok', {
        memberId, registrationId, action: result.action, attempt,
      });
      return result;
    }

    log.error('Failed to mark attendance:', result.error || result.message || result);
    agentLog('D', 'main-hardware-bridge.js:markAttendance', 'attendance mark failed', {
      memberId, registrationId, attempt, error: result.error || result.message, status: response.status,
    });
    if (attempt < MAX_ATTEMPTS && response.status >= 500) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return markAttendance(memberId, registrationId, attempt + 1);
    }
    return null;
  } catch (error) {
    log.error('Error in markAttendance:', error);
    if (attempt < MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return markAttendance(memberId, registrationId, attempt + 1);
    }
    return null;
  }
}

/**
 * Mark employee attendance via /api/employees/attendance/mark (with retries).
 */
async function markEmployeeAttendance(userId, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  try {
    const apiUrl = config.cloud?.base_url || 'https://bbkdashboard.vercel.app';
    const attendanceUrl = `${apiUrl}/api/employees/attendance/mark`;
    const response = await postJsonWithTimeout(attendanceUrl, { user_id: Number(userId) });

    if (!response.ok && !response.body) {
      log.error('Employee attendance request error:', response.error);
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 500 * attempt));
        return markEmployeeAttendance(userId, attempt + 1);
      }
      return null;
    }

    const result = response.body || {};
    if (result.error && attempt < MAX_ATTEMPTS && response.status >= 500) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return markEmployeeAttendance(userId, attempt + 1);
    }

    log.info(`Employee attendance: ${result.action || 'done'} for user_id=${userId}`);
    return result;
  } catch (error) {
    log.error('Error in markEmployeeAttendance:', error);
    if (attempt < MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, 500 * attempt));
      return markEmployeeAttendance(userId, attempt + 1);
    }
    return null;
  }
}

/**
 * Open door by sending command to fingerprint device
 */
async function openDoor() {
  try {
    if (!pythonWs || pythonWs.readyState !== WebSocket.OPEN) {
      log.error('Cannot open door: Python bridge not connected');
      return;
    }
    
    log.info('Opening door...');
    
    // Send door control command to Python bridge
    pythonWs.send(JSON.stringify({
      action: 'control_door',
      data: {
        action: 'open',
        duration: config.door?.open_duration || 3
      }
    }));
    
    log.info('Door open command sent');
  } catch (error) {
    log.error('Error opening door:', error);
  }
}

/**
 * Broadcast message to all renderer windows
 */
function broadcastToWindows(channel, data) {
  if (employeeWindow) {
    employeeWindow.webContents.send(channel, data);
  }
  if (memberWindow) {
    memberWindow.webContents.send(channel, data);
  }
}

/**
 * Show system notification
 */
function showNotification(title, body, type = 'info') {
  if (Notification.isSupported()) {
    new Notification({ title, body }).show();
  }
  log.info(`[Notification] ${title}: ${body}`);
}

/**
 * Send command to Python bridge
 */
function sendToPythonBridge(message) {
  if (pythonWs && pythonWs.readyState === WebSocket.OPEN) {
    pythonWs.send(JSON.stringify(message));
    log.info('Sent to Python bridge:', message);
  } else {
    log.warn('Python bridge not connected, queuing message');
    eventQueue.push(message);
  }
}

/**
 * Flush queued events when connection restored
 */
function flushEventQueue() {
  if (eventQueue.length === 0) return;
  
  log.info(`Flushing ${eventQueue.length} queued events...`);
  
  while (eventQueue.length > 0) {
    const event = eventQueue.shift();
    sendToPythonBridge(event);
  }
}

/**
 * Create application menu
 */
function createMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Dashboard',
          accelerator: 'Ctrl+D',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url);
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Settings',
          accelerator: 'Ctrl+,',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/dashboard/settings');
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Exit',
          accelerator: 'Ctrl+Q',
          click: () => {
            app.quit();
          }
        }
      ]
    },
    {
      label: 'View',
      submenu: [
        {
          label: 'Members',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/dashboard/members');
            }
          }
        },
        {
          label: 'Registrations',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/dashboard/registrations');
            }
          }
        },
        {
          label: 'Attendance',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/dashboard/attendance');
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Promotional Media',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/dashboard/member-screen');
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Member Kiosk',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/member-kiosk');
            }
          }
        },
        {
          label: 'Member Screen',
          click: () => {
            if (employeeWindow) {
              employeeWindow.loadURL(config.screens.employee.url + '/member-screen');
            }
          }
        },
        { type: 'separator' },
        {
          label: 'Reload',
          accelerator: 'Ctrl+R',
          click: (item, focusedWindow) => {
            if (focusedWindow) {
              focusedWindow.reload();
            }
          }
        },
        {
          label: 'Toggle DevTools',
          accelerator: 'Ctrl+Shift+I',
          click: (item, focusedWindow) => {
            if (focusedWindow) {
              focusedWindow.webContents.toggleDevTools();
            }
          }
        }
      ]
    },
    {
      label: 'Hardware',
      submenu: [
        {
          label: 'Try Again (Reconnect Hardware)',
          accelerator: 'Ctrl+R',
          click: async () => {
            showNotification('Retrying Hardware', 'Connecting to fingerprint and door lock…');
            const result = await retryHardwareConnection();
            const fp = result && result.fingerprint && result.fingerprint.connected;
            const door = result && result.doorlock && result.doorlock.connected;
            if (fp && door) {
              showNotification('Hardware Ready', 'Fingerprint and door lock connected');
            } else {
              await maybePromptHardwareRetry(null, { force: true });
            }
          }
        },
        {
          label: 'Fingerprint Device',
          submenu: [
            {
              label: 'Reconnect',
              click: async () => {
                const result = await retryHardwareConnection();
                showNotification(
                  'Fingerprint',
                  (result && result.fingerprint && result.fingerprint.connected)
                    ? 'Connected'
                    : ((result && result.fingerprint && result.fingerprint.error) || 'Not connected'),
                  (result && result.fingerprint && result.fingerprint.connected) ? undefined : 'error'
                );
              }
            },
            {
              label: 'Get Users',
              click: () => {
                sendToPythonBridge({
                  type: 'command',
                  action: 'get_users',
                  request_id: Date.now().toString()
                });
              }
            }
          ]
        },
        { type: 'separator' },
        {
          label: 'Test Door Lock',
          click: () => {
            sendToPythonBridge({
              type: 'command',
              action: 'open_door',
              payload: { duration: 5 },
              request_id: Date.now().toString()
            });
            showNotification('Door Test', 'Opening door for 5 seconds...');
          }
        },
        { type: 'separator' },
        {
          label: 'Gym-Bridge Status',
          click: () => {
            shell.openExternal(`http://localhost:${config.python_bridge.port}/health`);
          }
        }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Documentation',
          click: () => {
            require('electron').shell.openExternal('https://github.com/yourusername/bbk-hardware-bridge');
          }
        },
        { type: 'separator' },
        {
          label: 'About',
          click: () => {
            require('electron').dialog.showMessageBox({
              type: 'info',
              title: 'About BBK Hardware Bridge',
              message: 'BBK Gym Hardware Bridge v1.0.0',
              detail: 'Desktop application for managing gym hardware devices with cloud integration.'
            });
          }
        }
      ]
    }
  ];
  
  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

// ==================== IPC Handlers ====================

// Store pending enrollment requests (resolved by enrollment_complete / enrollment_error / WS response)
const pendingEnrollments = new Map();
const pendingEnrollmentByRequest = new Map();

/**
 * Handle fingerprint enrollment request from renderer
 */
ipcMain.handle('enroll-fingerprint', async (event, { user_id, name, finger_id, replace }) => {
  const key = enrollKey(user_id);
  log.info(`Enrollment requested for user ${user_id} (${name}), finger ${finger_id}, replace=${!!replace}`);
  // #region agent log
  agentLog('C', 'main-hardware-bridge.js:enroll-fingerprint', 'enroll IPC requested', {
    user_id, key, name, finger_id, replace: !!replace, user_id_type: typeof user_id,
  });
  // #endregion
  
  return new Promise((resolve, reject) => {
    const request_id = Date.now().toString();
    
    // Set timeout for enrollment (2 minutes — device waits for finger press)
    const timeout = setTimeout(() => {
      if (pendingEnrollments.has(key)) {
        pendingEnrollments.delete(key);
        pendingEnrollmentByRequest.delete(request_id);
        // #region agent log
        agentLog('C', 'main-hardware-bridge.js:enroll-fingerprint', 'enroll TIMEOUT', {
          user_id, key, user_id_type: typeof user_id,
        });
        // #endregion
        // Ask Python to recover capture/session so the next enroll is not stuck
        fetch(`http://127.0.0.1:${(config.python_bridge && config.python_bridge.port) || 8000}/fingerprint/capture/start`, {
          method: 'POST',
        }).catch(() => {});
        reject(new Error('Enrollment timeout - please try again'));
      }
    }, 120000);

    pendingEnrollments.set(key, { resolve, reject, timeout, request_id });
    pendingEnrollmentByRequest.set(request_id, key);
    
    // Send command to Python with name + replace flag for updates
    sendToPythonBridge({
      type: 'command',
      action: 'enroll_fingerprint',
      payload: {
        user_id: key,
        name: name || `User ${user_id}`,
        finger_id: finger_id ?? 0,
        replace: !!replace,
      },
      request_id
    });
    
    log.info(`Enrollment command sent for user ${key}, waiting for device...`);
  });
});

/**
 * Delete a user (and their fingerprints) from the ZK device
 */
ipcMain.handle('delete-fingerprint-user', async (event, { user_id }) => {
  log.info(`Delete fingerprint user requested: ${user_id}`);

  if (!user_id && user_id !== 0) {
    return { success: false, error: 'user_id is required' };
  }

  // Prefer local HTTP bridge (returns real success/error); fall back to WS command
  try {
    const port = (config.python_bridge && config.python_bridge.port) || 8000;
    const res = await fetch(`http://127.0.0.1:${port}/fingerprint/user/${user_id}`, {
      method: 'DELETE',
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.success !== false) {
      return { success: true, message: data.message || `User ${user_id} deleted` };
    }
    // If HTTP failed, still try WS
    log.warn('HTTP delete failed, trying WS command:', data.error || res.status);
  } catch (err) {
    log.warn('HTTP delete unavailable, trying WS command:', err.message);
  }

  sendToPythonBridge({
    type: 'command',
    action: 'delete_user',
    payload: { user_id },
    request_id: Date.now().toString(),
  });

  return { success: true, message: `Delete command sent for user ${user_id}` };
});

/**
 * Handle door open request from renderer
 */
ipcMain.handle('open-door', async (event, { duration = 5 }) => {
  log.info(`Door open requested for ${duration} seconds`);
  
  sendToPythonBridge({
    type: 'command',
    action: 'open_door',
    payload: { duration },
    request_id: Date.now().toString()
  });
  
  return { success: true, message: `Door will open for ${duration} seconds` };
});

/**
 * Handle door close request from renderer
 */
ipcMain.handle('close-door', async (event) => {
  log.info('Door close requested');
  
  sendToPythonBridge({
    type: 'command',
    action: 'close_door',
    request_id: Date.now().toString()
  });
  
  return { success: true, message: 'Door closing' };
});

/**
 * Get hardware status
 */
ipcMain.handle('get-hardware-status', async (event) => {
  const bridgeStatus = await getHardwareStatusFromBridge();
  return {
    python_bridge: {
      connected: pythonWs && pythonWs.readyState === WebSocket.OPEN,
      reconnect_attempts: reconnectAttempts
    },
    fingerprint: {
      configured: !!(config.hardware && config.hardware.fingerprint && config.hardware.fingerprint.ip),
      connected: !!(bridgeStatus && bridgeStatus.fingerprint && bridgeStatus.fingerprint.connected)
    },
    doorlock: {
      configured: !!(config.hardware && config.hardware.doorlock && config.hardware.doorlock.port),
      connected: !!(bridgeStatus && bridgeStatus.doorlock && bridgeStatus.doorlock.connected),
      port: bridgeStatus && bridgeStatus.doorlock ? bridgeStatus.doorlock.port : null
    }
  };
});

// Member screen: download promotional media once and serve from disk
ipcMain.handle('media:sync', async (event, list) => {
  return mediaCache.syncMedia(list);
});

ipcMain.handle('retry-hardware', async () => {
  return await retryHardwareConnection();
});

// ==================== App Lifecycle ====================

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

app.on('second-instance', () => {
  if (employeeWindow) {
    if (employeeWindow.isMinimized()) employeeWindow.restore();
    employeeWindow.focus();
  }
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  log.info('App ready, initializing...');

  // Serve cached promotional media (bbk-media://) to the member screen
  mediaCache.registerProtocolHandler();
  
  // Load config
  loadConfig();
  
  // Create windows
  createEmployeeWindow();
  createMemberWindow();
  
  // Create menu
  createMenu();
  
  // Start Python bridge
  startPythonBridge();
  
  log.info('Initialization complete');
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createEmployeeWindow();
  }
});

app.on('before-quit', async (event) => {
  // A duplicate launch must not tear down the running instance's bridge
  if (!gotSingleInstanceLock || cleanupDone) return;
  // Electron does not wait for async listeners, so hold the quit until cleanup finishes
  event.preventDefault();
  if (isQuitting) return;
  isQuitting = true;
  log.info('App quitting, cleaning up...');
  
  try {
    // Stop Cloudflare tunnel
    await stopCloudflareTunnel();
    
    // Close WebSocket
    if (pythonWs) {
      pythonWs.close();
    }
    
    // Kill Python process gracefully
    if (pythonProcess) {
      try {
        pythonProcess.kill('SIGTERM');
        await new Promise(resolve => setTimeout(resolve, 1000));
      } catch (err) {
        log.error('Error killing python process:', err);
      }
    }
    
    // Force kill any remaining BBK-Bridge processes
    await killExistingBridge();
  } finally {
    cleanupDone = true;
    log.info('Cleanup complete');
    app.quit();
  }
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  log.error('Uncaught exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  log.error('Unhandled rejection at:', promise, 'reason:', reason);
});
