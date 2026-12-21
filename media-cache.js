/**
 * Media cache for the member (kiosk) screen.
 *
 * Promotional videos/images are downloaded from remote storage (Vercel Blob)
 * once, stored in userData/media-cache and served to the kiosk window through
 * the custom `bbk-media://local/<file>` protocol (with HTTP Range support so
 * <video> seeking/looping works).
 */

const { app, net, protocol } = require('electron');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const log = require('electron-log');

const SCHEME = 'bbk-media';
const MIME = {
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/mp4',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif'
};

let cacheDir = null;
let syncChain = Promise.resolve();

/** Must be called BEFORE app is ready. */
function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        bypassCSP: true
      }
    }
  ]);
}

function getCacheDir() {
  if (!cacheDir) {
    cacheDir = path.join(app.getPath('userData'), 'media-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
  }
  return cacheDir;
}

function extensionFor(item) {
  try {
    const ext = path.extname(new URL(item.file_url).pathname).replace('.', '').toLowerCase();
    if (MIME[ext]) return ext;
  } catch (_) { /* fall through */ }
  return item.media_type === 'video' ? 'mp4' : 'jpg';
}

function fileNameFor(item) {
  const hash = crypto.createHash('sha1').update(String(item.file_url)).digest('hex').slice(0, 10);
  return `${Number(item.id)}-${hash}.${extensionFor(item)}`;
}

function toLocalUrl(fileName) {
  return `${SCHEME}://local/${fileName}`;
}

async function downloadOne(item, fileName) {
  const finalPath = path.join(getCacheDir(), fileName);
  const partPath = `${finalPath}.part`;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await net.fetch(item.file_url);
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath));
      fs.renameSync(partPath, finalPath);
      log.info(`[media-cache] Downloaded ${fileName}`);
      return true;
    } catch (err) {
      try { fs.unlinkSync(partPath); } catch (_) { /* ignore */ }
      log.warn(`[media-cache] Download failed (${attempt}/${maxAttempts}) for ${item.file_url}: ${err.message}`);
      if (attempt < maxAttempts) await new Promise((r) => setTimeout(r, 2000 * attempt));
    }
  }
  return false;
}

async function doSync(list) {
  const dir = getCacheDir();
  const items = (Array.isArray(list) ? list : []).filter(
    (i) => i && Number.isFinite(Number(i.id)) && typeof i.file_url === 'string' && /^https?:\/\//i.test(i.file_url)
  );

  const wanted = new Map(items.map((i) => [fileNameFor(i), i]));
  const result = {};

  for (const [fileName, item] of wanted) {
    const filePath = path.join(dir, fileName);
    let ok = fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
    if (!ok) ok = await downloadOne(item, fileName);
    if (ok) result[item.id] = toLocalUrl(fileName);
  }

  // Remove cached files that are no longer in the media list (and stale .part files)
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!wanted.has(name)) {
        fs.unlink(path.join(dir, name), () => {});
      }
    }
  } catch (err) {
    log.warn(`[media-cache] Cleanup failed: ${err.message}`);
  }

  return result;
}

/**
 * Download missing media and return { [id]: 'bbk-media://local/<file>' } for
 * items that are fully cached. Calls are serialized.
 */
function syncMedia(list) {
  const run = syncChain.then(() => doSync(list)).catch((err) => {
    log.error(`[media-cache] Sync failed: ${err.message}`);
    return {};
  });
  syncChain = run.then(() => undefined);
  return run;
}

/** Serve cached files with Range support. Call after app is ready. */
function registerProtocolHandler() {
  protocol.handle(SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      const fileName = path.basename(decodeURIComponent(url.pathname));
      const filePath = path.join(getCacheDir(), fileName);
      if (!fs.existsSync(filePath) || fileName.endsWith('.part')) {
        return new Response('Not found', { status: 404 });
      }

      const size = fs.statSync(filePath).size;
      const ext = path.extname(fileName).replace('.', '').toLowerCase();
      const headers = {
        'Content-Type': MIME[ext] || 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-store'
      };

      const range = request.headers.get('range');
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        if (m) {
          let start = m[1] === '' ? size - parseInt(m[2], 10) : parseInt(m[1], 10);
          let end = m[1] === '' || m[2] === '' ? size - 1 : parseInt(m[2], 10);
          if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= size) {
            return new Response('Range not satisfiable', {
              status: 416,
              headers: { 'Content-Range': `bytes */${size}` }
            });
          }
          end = Math.min(end, size - 1);
          start = Math.max(start, 0);
          return new Response(Readable.toWeb(fs.createReadStream(filePath, { start, end })), {
            status: 206,
            headers: {
              ...headers,
              'Content-Range': `bytes ${start}-${end}/${size}`,
              'Content-Length': String(end - start + 1)
            }
          });
        }
      }

      return new Response(Readable.toWeb(fs.createReadStream(filePath)), {
        status: 200,
        headers: { ...headers, 'Content-Length': String(size) }
      });
    } catch (err) {
      log.error(`[media-cache] Protocol error: ${err.message}`);
      return new Response('Error', { status: 500 });
    }
  });
}

module.exports = { registerScheme, registerProtocolHandler, syncMedia };
