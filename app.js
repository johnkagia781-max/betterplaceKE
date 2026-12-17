'use strict';
// Heha website server for cPanel "Setup Node.js App" (Phusion Passenger) or any Node.js host.
//
// The website is a prebuilt static Next.js export in ./site. This server:
//  - serves those files with the same security headers as the nginx and Cloudflare setups;
//  - writes the Supabase address and public anon key from the host's environment variables
//    into each page (window.__HEHA_CONFIG__), so the same build works for any Supabase project;
//  - refuses to start if it is given a service_role or secret key, which must never reach a browser.
//
// No npm packages are needed: only Node.js's own modules (Node 18 or newer).

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, 'site');
const ROOT_PREFIX = ROOT + path.sep;
const MAX_CACHED_FILE = 5 * 1024 * 1024; // files above this are streamed, not kept in memory
const MAX_URL_LENGTH = 2048;

// ---------------------------------------------------------------------------
// Settings from the environment
// ---------------------------------------------------------------------------

loadDotEnv(path.join(__dirname, '.env'));

function loadDotEnv(file) {
  // Optional .env next to app.js, for hosts without an environment-variable screen. Values
  // already set by the host win. Plain KEY=value lines only; nothing is evaluated.
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

const env = (...names) => {
  for (const n of names) {
    const v = process.env[n];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
};

function fail(message) {
  console.error('[heha] ' + message);
  process.exit(1);
}

// An origin we are willing to put in the page and in the CSP: https, or http on this machine.
function parseOrigin(value, name) {
  let u;
  try { u = new URL(value); } catch { fail(`${name} is not a valid web address.`); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) fail(`${name} must start with https://`);
  if (u.username || u.password) fail(`${name} must not contain a user name or password.`);
  return u.origin;
}

// Decodes a JWT's middle part without trusting it, only to see which role the key is for.
function jwtRole(key) {
  const parts = key.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return payload && typeof payload === 'object' && typeof payload.role === 'string' ? payload.role : null;
  } catch { return null; }
}

const supabaseUrlRaw = env('SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_URL');
const anonKey = env('SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_ANON_KEY');

if (!supabaseUrlRaw || !anonKey) {
  fail('Set SUPABASE_URL and SUPABASE_ANON_KEY in Setup Node.js App > Environment variables (see SETUP.md), then restart the app.');
}
const supabaseOrigin = parseOrigin(supabaseUrlRaw, 'SUPABASE_URL');

if (anonKey.length > 1024 || !/^[A-Za-z0-9._-]+$/.test(anonKey)) fail('SUPABASE_ANON_KEY does not look like a Supabase key.');
if (anonKey.startsWith('sb_secret_') || jwtRole(anonKey) === 'service_role') {
  fail('SUPABASE_ANON_KEY is a secret (service_role) key. Use the public anon or publishable key; the secret key must never be put on a website.');
}
if (!anonKey.startsWith('sb_publishable_') && jwtRole(anonKey) !== 'anon') {
  fail('SUPABASE_ANON_KEY must be the "anon" or "publishable" key from Supabase > Project Settings > API.');
}

// Extra places photos and videos are loaded from (for example https://media.example.co.ke),
// separated by spaces or commas.
const mediaOrigins = env('HEHA_MEDIA_URL')
  .split(/[\s,]+/)
  .filter(Boolean)
  .slice(0, 10)
  .map((v) => parseOrigin(v, 'HEHA_MEDIA_URL'));

const wsOrigin = supabaseOrigin.replace(/^http/, 'ws');

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

// 'unsafe-inline' for scripts is required by the Next.js static export (it inlines page data
// and the config line below). Everything else is locked to the services Heha uses.
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: https: ${supabaseOrigin}`,
  `media-src 'self' blob: https: ${supabaseOrigin}`,
  "font-src 'self' data: https://tiles.openfreemap.org",
  ['connect-src', "'self'", supabaseOrigin, wsOrigin, 'https://tiles.openfreemap.org', 'https://tile.openstreetmap.org',
    'https://*.r2.cloudflarestorage.com', 'https://*.r2.dev', ...mediaOrigins].join(' '),
  "worker-src 'self' blob:",
  'child-src blob:',
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'"
].join('; ');

const SECURITY_HEADERS = {
  'Content-Security-Policy': csp,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=(self), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm'
};
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.txt', '.xml', '.svg', '.map']);

// The line written into each page. JSON is escaped so no value can close the <script> tag.
const configJson = JSON.stringify({ supabaseUrl: supabaseOrigin, supabaseAnonKey: anonKey })
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
const CONFIG_TAG = `<script>window.__HEHA_CONFIG__=${configJson};</script>`;

function injectConfig(html) {
  const i = html.search(/<head(?:\s[^>]{0,200})?>/i);
  if (i < 0) return CONFIG_TAG + html;
  const end = html.indexOf('>', i) + 1;
  return html.slice(0, end) + CONFIG_TAG + html.slice(end);
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const cache = new Map(); // absolute path -> { body, gz, etag, type, size }

async function loadFile(abs, stat) {
  const hit = cache.get(abs);
  const etag = `W/"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  if (hit && hit.etag === etag) return hit;
  const ext = path.extname(abs).toLowerCase();
  const type = TYPES[ext] || 'application/octet-stream';
  if (stat.size > MAX_CACHED_FILE) return { stream: true, etag, type, size: stat.size, ext };
  let body = await fsp.readFile(abs);
  if (ext === '.html') body = Buffer.from(injectConfig(body.toString('utf8')), 'utf8');
  const gz = COMPRESSIBLE.has(ext) && body.length > 1024 ? zlib.gzipSync(body, { level: 9 }) : null;
  const entry = { body, gz, etag, type, size: body.length, ext };
  cache.set(abs, entry);
  return entry;
}

async function statFile(abs) {
  try {
    const s = await fsp.stat(abs);
    return s.isFile() ? s : s.isDirectory() ? 'dir' : null;
  } catch { return null; }
}

// Turns the request path into a file under ./site, or null. Never leaves ./site.
function safeJoin(urlPath) {
  const abs = path.resolve(ROOT, '.' + urlPath);
  if (abs !== ROOT && !abs.startsWith(ROOT_PREFIX)) return null;
  return abs;
}

const UUID_LISTING = /^\/listing\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

function send(res, status, headers, body, isHead) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(isHead ? undefined : body);
}

function sendText(res, status, text, isHead, extra = {}) {
  send(res, status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...extra }, text, isHead);
}

// Redirects stay on this site: the address is always a path we built, never a Host header.
function redirect(res, location, isHead) {
  const safe = '/' + location.replace(/^[/\\]+/, '');
  send(res, 301, { Location: safe, 'Cache-Control': 'public, max-age=3600', 'Content-Type': 'text/plain; charset=utf-8' }, 'Moved', isHead);
}

async function serveEntry(req, res, abs, stat, status, isHead) {
  const f = await loadFile(abs, stat);
  const rel = abs.slice(ROOT.length).split(path.sep).join('/');
  const cacheControl = rel.startsWith('/_next/static/')
    ? 'public, max-age=31536000, immutable'
    : f.ext === '.html' ? 'no-cache' : 'public, max-age=3600';
  const headers = { 'Content-Type': f.type, 'Cache-Control': cacheControl, ETag: f.etag, Vary: 'Accept-Encoding' };

  if (status === 200 && req.headers['if-none-match'] === f.etag) return send(res, 304, headers, undefined, true);

  if (f.stream) {
    headers['Content-Length'] = String(f.size);
    res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
    if (isHead) return res.end();
    const s = fs.createReadStream(abs);
    s.on('error', () => res.destroy());
    return s.pipe(res);
  }
  const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '').slice(0, 200));
  const useGz = f.gz && acceptsGzip;
  const body = useGz ? f.gz : f.body;
  if (useGz) headers['Content-Encoding'] = 'gzip';
  headers['Content-Length'] = String(body.length);
  send(res, status, headers, body, isHead);
}

async function notFound(req, res, isHead) {
  const abs = path.join(ROOT, '404.html');
  const stat = await statFile(abs);
  if (stat && stat !== 'dir') return serveEntry(req, res, abs, stat, 404, isHead);
  return sendText(res, 404, 'Not found', isHead);
}

async function handle(req, res) {
  const isHead = req.method === 'HEAD';
  if (req.method !== 'GET' && !isHead) return sendText(res, 405, 'Method not allowed', false, { Allow: 'GET, HEAD' });
  // A static site takes no request bodies; refusing them closes off request smuggling tricks.
  if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0) {
    res.setHeader('Connection', 'close');
    return sendText(res, 400, 'Bad request', isHead);
  }

  const rawUrl = req.url || '/';
  if (rawUrl.length > MAX_URL_LENGTH || !rawUrl.startsWith('/')) return sendText(res, 400, 'Bad request', isHead);
  const q = rawUrl.indexOf('?');
  const rawPath = q < 0 ? rawUrl : rawUrl.slice(0, q);
  const query = q < 0 ? '' : rawUrl.slice(q);

  let urlPath;
  try { urlPath = decodeURIComponent(rawPath); } catch { return sendText(res, 400, 'Bad request', isHead); }
  if (/[\u0000-\u001f\\]/.test(urlPath)) return sendText(res, 400, 'Bad request', isHead);
  urlPath = path.posix.normalize(urlPath);

  if (urlPath === '/healthz') return sendText(res, 200, 'ok\n', isHead);

  // Links from the first version of Heha (/listing/<id>) keep working.
  const legacy = UUID_LISTING.exec(urlPath);
  if (legacy) return redirect(res, `/listing/?id=${legacy[1].toLowerCase()}`, isHead);

  // No hidden files (.env and the like), except the standard /.well-known/ folder.
  if (urlPath.split('/').some((seg) => seg.startsWith('.') && seg !== '.well-known')) return notFound(req, res, isHead);

  const abs = safeJoin(urlPath);
  if (!abs) return notFound(req, res, isHead);

  const stat = await statFile(abs);
  if (stat === 'dir') {
    if (!urlPath.endsWith('/')) return redirect(res, urlPath + '/' + query, isHead);
    const index = path.join(abs, 'index.html');
    const s = await statFile(index);
    if (s && s !== 'dir') return serveEntry(req, res, index, s, 200, isHead);
    return notFound(req, res, isHead);
  }
  if (stat) return serveEntry(req, res, abs, stat, 200, isHead);

  // /signin -> /signin/ when that page exists (the site is built with trailing slashes).
  if (!urlPath.endsWith('/')) {
    const s = await statFile(path.join(abs, 'index.html'));
    if (s && s !== 'dir') return redirect(res, urlPath + '/' + query, isHead);
    const html = abs + '.html';
    const h = await statFile(html);
    if (h && h !== 'dir') return serveEntry(req, res, html, h, 200, isHead);
  }
  return notFound(req, res, isHead);
}

if (!fs.existsSync(path.join(ROOT, 'index.html'))) fail('The prebuilt website is missing: ./site/index.html was not found next to app.js.');

const server = http.createServer({ maxHeaderSize: 16 * 1024 }, (req, res) => {
  handle(req, res).catch((err) => {
    console.error('[heha] request failed:', err && err.message ? err.message : err);
    if (!res.headersSent) sendText(res, 500, 'Something went wrong', req.method === 'HEAD');
    else res.destroy();
  });
});

// Slow or endless requests are cut off so they cannot tie the app up.
server.headersTimeout = 20_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 5_000;
server.maxHeadersCount = 100;
server.maxRequestsPerSocket = 1000;

// cPanel's Passenger passes PORT (sometimes a socket path); elsewhere default to 3000.
const port = process.env.PORT || 3000;
server.listen(port, () => {
  console.log(`[heha] website running on ${typeof port === 'string' && !/^\d+$/.test(port) ? port : 'port ' + port}, Supabase ${supabaseOrigin}`);
});

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
