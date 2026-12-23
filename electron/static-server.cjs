'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const PREFERRED_PORTS = [47832, 47833, 47834, 47835, 47836, 0];

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
};

const HTML_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com https://www.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https://*.googleusercontent.com https://www.gstatic.com; media-src 'self' data: blob:; connect-src 'self' https://*.web.app https://*.vercel.app https://*.googleapis.com https://*.firebaseio.com https://*.firebaseapp.com https://*.firebasestorage.app https://*.cloudfunctions.net https://*.run.app https://accounts.google.com wss://*.firebaseio.com wss://*.googleapis.com; frame-src 'self' https://*.firebaseapp.com https://accounts.google.com https://apis.google.com https://www.google.com; worker-src 'self' blob:; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'";

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serveFile(req, res, filePath, isIndexFallback) {
  fs.stat(filePath, (statErr, stats) => {
    if (statErr || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const baseName = path.basename(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const totalSize = stats.size;
    const isServiceWorker = baseName === 'firebase-messaging-sw.js' || baseName === 'sw.js';
    const isDynamicAsset = ext === '.html' || ext === '.webmanifest' || isServiceWorker || isIndexFallback;
    const cacheControl = isDynamicAsset
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=31536000, immutable';

    const isHtml = ext === '.html' || isIndexFallback;
    const commonHeaders = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
      ...BASE_SECURITY_HEADERS,
      ...(isHtml ? { 'Content-Security-Policy': HTML_CONTENT_SECURITY_POLICY } : {}),
      ...(isServiceWorker ? { 'Service-Worker-Allowed': '/' } : {}),
    };

    const rangeHeader = req.headers.range;
    if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
      const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
      let start = startStr ? Number.parseInt(startStr, 10) : 0;
      let end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;

      if (Number.isNaN(start)) start = 0;
      if (Number.isNaN(end) || end >= totalSize) end = totalSize - 1;

      if (start > end || start < 0 || start >= totalSize) {
        res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
        res.end();
        return;
      }

      const chunkSize = end - start + 1;
      res.writeHead(206, {
        ...commonHeaders,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': chunkSize,
      });

      if (req.method === 'HEAD') {
        res.end();
        return;
      }

      const stream = fs.createReadStream(filePath, { start, end });
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, {
      ...commonHeaders,
      'Content-Length': totalSize,
    });

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    stream.pipe(res);
  });
}

function tryListen(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * Starts a local HTTP server serving Vite's production dist/ folder.
 * Uses a stable localhost port so Firebase Auth IndexedDB sessions persist across restarts and updates.
 */
async function startStaticServer(distDir, options = {}) {
  const bindHost = typeof options.host === 'string' && options.host ? options.host : '127.0.0.1';
  const normalizedRoot = path.resolve(distDir);
  const indexHtmlPath = path.join(normalizedRoot, 'index.html');
  let cachedIndexBuffer = null;
  try {
    cachedIndexBuffer = fs.readFileSync(indexHtmlPath);
  } catch {
    cachedIndexBuffer = null;
  }

  const sendIndexHtml = (req, res) => {
    if (cachedIndexBuffer) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': cachedIndexBuffer.length,
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        ...BASE_SECURITY_HEADERS,
        'Content-Security-Policy': HTML_CONTENT_SECURITY_POLICY,
      });
      res.end(req.method === 'HEAD' ? undefined : cachedIndexBuffer);
      return;
    }
    serveFile(req, res, indexHtmlPath, true);
  };

  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Method Not Allowed');
      return;
    }

    let pathname = '/';
    try {
      const parsed = new URL(req.url || '/', 'http://localhost');
      pathname = decodeURIComponent(parsed.pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad Request');
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      sendIndexHtml(req, res);
      return;
    }

    const relativePath = pathname.replace(/^\/+/, '');
    const candidate = path.resolve(normalizedRoot, relativePath);

    // Block path traversal outside dist/
    if (candidate !== normalizedRoot && !candidate.startsWith(normalizedRoot + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden');
      return;
    }

    fs.stat(candidate, (err, stats) => {
      if (!err && stats.isFile()) {
        serveFile(req, res, candidate, false);
        return;
      }

      // If requesting a missing static asset with an extension, return 404 rather than index.html
      if (path.extname(relativePath) && relativePath !== 'index.html') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not Found');
        return;
      }

      // SPA fallback
      sendIndexHtml(req, res);
    });
  });

  let boundPort = null;
  let lastError = null;
  const primaryPort = PREFERRED_PORTS[0];
  const primaryRetries =
    typeof options.primaryPortRetries === 'number' ? options.primaryPortRetries : 10;

  // Retry the primary port briefly so fast update restarts keep the exact same localhost origin
  // (preserving Chromium IndexedDB, Firebase Auth session, and localStorage without interruption).
  for (let attempt = 0; attempt <= primaryRetries; attempt += 1) {
    try {
      boundPort = await tryListen(server, primaryPort, bindHost);
      break;
    } catch (err) {
      lastError = err;
      if (err && err.code === 'EADDRINUSE' && attempt < primaryRetries) {
        await waitMs(150);
        continue;
      }
      break;
    }
  }

  if (boundPort === null) {
    for (const candidatePort of PREFERRED_PORTS.slice(1)) {
      try {
        boundPort = await tryListen(server, candidatePort, bindHost);
        break;
      } catch (err) {
        lastError = err;
      }
    }
  }

  if (boundPort === null) {
    throw lastError || new Error('No se pudo iniciar el servidor interno de la aplicación.');
  }

  return {
    server,
    port: boundPort,
    url: `http://localhost:${boundPort}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

module.exports = { startStaticServer };
