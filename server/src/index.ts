import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, mkdirSync, statSync, unlink, writeFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Readable } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC_DIR = process.env.LAVA_PUBLIC_DIR || path.resolve(HERE, '../public');
const DATA_DIR = process.env.LAVA_DATA_DIR || path.resolve(HERE, '../../data');
const UPLOADS_DIR = process.env.LAVA_UPLOADS_DIR || path.join(DATA_DIR, 'uploads');
const DB_PATH = process.env.LAVA_DB_PATH || path.join(DATA_DIR, 'lava.sqlite');
const PORT = Number(process.env.PORT || 8899);
const MAX_UPLOAD_BYTES = Number(process.env.LAVA_MAX_UPLOAD_MB || 100) * 1024 * 1024;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_COOKIE = 'lava_session';

mkdirSync(UPLOADS_DIR, { recursive: true });
mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_notes_user_updated ON notes(user_id, updated_at DESC);
  CREATE TABLE IF NOT EXISTS attachments (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    kind TEXT NOT NULL,
    storage_path TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_attachments_user_created ON attachments(user_id, created_at DESC);
`);

type User = { id: string; email: string; name: string };
type Note = { id: string; title: string; text: string; createdAt: string; updatedAt: string };
type Attachment = { id: string; filename: string; mime: string; size: number; kind: 'image' | 'video'; createdAt: string; url: string };

function nowIso(): string {
  return new Date().toISOString();
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `${salt.toString('hex')}:${derived.toString('hex')}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [saltHex, hashHex] = stored.split(':');
  if (!saltHex || !hashHex) return false;
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function publicUser(user: User): User {
  return { id: user.id, email: user.email, name: user.name };
}

function cookieValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return null;
}

function getToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ')) return header.slice(7);
  return cookieValue(req, SESSION_COOKIE);
}

function authUser(req: IncomingMessage): User | null {
  const token = getToken(req);
  if (!token) return null;
  const row = db.prepare(`
    SELECT u.id, u.email, u.name, u.password_hash AS password_hash, s.expires_at AS expires_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(sha256(token)) as (User & { password_hash: string; expires_at: number }) | undefined;
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
    return null;
  }
  return publicUser(row);
}

function createSession(res: ServerResponse, userId: string, secure: boolean): void {
  const token = randomBytes(32).toString('hex');
  const expires = Date.now() + SESSION_TTL_MS;
  db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(sha256(token), userId, nowIso(), expires);
  const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', cookie);
}

function clearSession(req: IncomingMessage, res: ServerResponse): void {
  const token = getToken(req);
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
}

function isSecureRequest(req: IncomingMessage): boolean {
  return req.headers['x-forwarded-proto'] === 'https' || process.env.LAVA_COOKIE_SECURE === '1';
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function bad(res: ServerResponse, status: number, error: string): void {
  json(res, status, { error });
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1024 * 1024) return null;
    chunks.push(buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  } catch {
    return null;
  }
}

function noteFromRow(row: Record<string, unknown>): Note {
  return {
    id: String(row.id),
    title: String(row.title),
    text: String(row.text),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function attachmentFromRow(row: Record<string, unknown>): Attachment {
  return {
    id: String(row.id),
    filename: String(row.filename),
    mime: String(row.mime),
    size: Number(row.size),
    kind: row.kind === 'video' ? 'video' : 'image',
    createdAt: String(row.created_at),
    url: `/api/files/${String(row.id)}`,
  };
}

async function handleRegister(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  if (!body) return bad(res, 400, 'Некорректный JSON');
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  const name = String(body.name ?? '').trim().slice(0, 80) || email.split('@')[0] || 'Пользователь';
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return bad(res, 400, 'Нужен корректный e-mail');
  if (password.length < 6) return bad(res, 400, 'Пароль — минимум 6 символов');
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) return bad(res, 409, 'Пользователь с таким e-mail уже есть');
  const id = randomUUID();
  db.prepare('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, email, name, hashPassword(password), nowIso());
  createSession(res, id, isSecureRequest(req));
  return json(res, 201, { user: { id, email, name } });
}

async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readJson(req);
  if (!body) return bad(res, 400, 'Некорректный JSON');
  const email = String(body.email ?? '').trim().toLowerCase();
  const password = String(body.password ?? '');
  const row = db.prepare('SELECT id, email, name, password_hash FROM users WHERE email = ?').get(email) as (User & { password_hash: string }) | undefined;
  if (!row || !verifyPassword(password, row.password_hash)) return bad(res, 401, 'Неверный e-mail или пароль');
  createSession(res, row.id, isSecureRequest(req));
  return json(res, 200, { user: publicUser(row) });
}

async function handleCreateNote(req: IncomingMessage, res: ServerResponse, user: User): Promise<void> {
  const body = await readJson(req);
  if (!body) return bad(res, 400, 'Некорректный JSON');
  const title = String(body.title ?? '').trim().slice(0, 200) || 'Без названия';
  const text = String(body.text ?? '');
  if (text.length > 500_000) return bad(res, 413, 'Заметка слишком большая');
  const id = randomUUID();
  const at = nowIso();
  db.prepare('INSERT INTO notes (id, user_id, title, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, user.id, title, text, at, at);
  return json(res, 201, { note: { id, title, text, createdAt: at, updatedAt: at } });
}

function getOwnedNote(user: User, id: string): Note | null {
  const row = db.prepare('SELECT id, title, text, created_at, updated_at FROM notes WHERE id = ? AND user_id = ?')
    .get(id, user.id) as Record<string, unknown> | undefined;
  return row ? noteFromRow(row) : null;
}

async function handleUpdateNote(req: IncomingMessage, res: ServerResponse, user: User, id: string): Promise<void> {
  const current = getOwnedNote(user, id);
  if (!current) return bad(res, 404, 'Заметка не найдена');
  const body = await readJson(req);
  if (!body) return bad(res, 400, 'Некорректный JSON');
  const title = body.title === undefined ? current.title : String(body.title).trim().slice(0, 200) || 'Без названия';
  const text = body.text === undefined ? current.text : String(body.text);
  if (text.length > 500_000) return bad(res, 413, 'Заметка слишком большая');
  const at = nowIso();
  db.prepare('UPDATE notes SET title = ?, text = ?, updated_at = ? WHERE id = ? AND user_id = ?')
    .run(title, text, at, id, user.id);
  return json(res, 200, { note: { ...current, title, text, updatedAt: at } });
}

async function handleUpload(req: IncomingMessage, res: ServerResponse, user: User): Promise<void> {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > MAX_UPLOAD_BYTES + 1024 * 1024) return bad(res, 413, 'Файл больше лимита');
  const contentType = String(req.headers['content-type'] || '');
  if (!contentType.startsWith('multipart/form-data')) return bad(res, 415, 'Нужен multipart/form-data');
  let form: FormData;
  try {
    const webBody = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    form = await new Response(webBody, { headers: { 'content-type': contentType } }).formData();
  } catch {
    return bad(res, 400, 'Не удалось прочитать файл');
  }
  const value = form.get('file');
  if (!value || typeof value === 'string' || !('arrayBuffer' in value)) return bad(res, 400, 'Нет поля file');
  const file = value as File;
  const mime = String(file.type || '').toLowerCase();
  const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : null;
  if (!kind) return bad(res, 415, 'Можно загрузить только фото или видео');
  if (file.size > MAX_UPLOAD_BYTES) return bad(res, 413, 'Файл больше лимита');
  if (file.size === 0) return bad(res, 400, 'Пустой файл');
  const id = randomUUID();
  const safeExt = path.extname(file.name || '').toLowerCase().replace(/[^.a-z0-9]/g, '').slice(0, 10) || (kind === 'video' ? '.bin' : '.bin');
  const storagePath = path.join(UPLOADS_DIR, `${id}${safeExt}`);
  writeFileSync(storagePath, Buffer.from(await file.arrayBuffer()));
  const at = nowIso();
  db.prepare('INSERT INTO attachments (id, user_id, filename, mime, size, kind, storage_path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, user.id, String(file.name || 'file').slice(0, 240), mime, file.size, kind, storagePath, at);
  return json(res, 201, { attachment: { id, filename: file.name || 'file', mime, size: file.size, kind, createdAt: at, url: `/api/files/${id}` } });
}

function serveAttachment(req: IncomingMessage, res: ServerResponse, user: User, id: string): void {
  const row = db.prepare('SELECT * FROM attachments WHERE id = ? AND user_id = ?').get(id, user.id) as Record<string, unknown> | undefined;
  if (!row) return bad(res, 404, 'Файл не найден');
  const filePath = String(row.storage_path);
  if (!existsSync(filePath)) return bad(res, 404, 'Файл не найден на диске');
  const size = statSync(filePath).size;
  const range = req.headers.range;
  res.setHeader('Content-Type', String(row.mime));
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${size}`);
      res.end();
      return;
    }
    const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2] || 0));
    const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${size}`);
      res.end();
      return;
    }
    res.statusCode = 206;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
    res.setHeader('Content-Length', String(end - start + 1));
    if (req.method === 'HEAD') { res.end(); return; }
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }
  res.statusCode = 200;
  res.setHeader('Content-Length', String(size));
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(filePath).pipe(res);
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

async function routeApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const method = req.method || 'GET';
  const pathname = url.pathname;

  if (pathname === '/api/health' && method === 'GET') {
    json(res, 200, { ok: true, service: 'lava-cloud', time: nowIso() });
    return true;
  }
  if (pathname === '/api/auth/register' && method === 'POST') {
    await handleRegister(req, res);
    return true;
  }
  if (pathname === '/api/auth/login' && method === 'POST') {
    await handleLogin(req, res);
    return true;
  }
  if (pathname === '/api/auth/logout' && method === 'POST') {
    clearSession(req, res);
    json(res, 200, { ok: true });
    return true;
  }

  const user = authUser(req);
  if (pathname === '/api/auth/me' && method === 'GET') {
    json(res, 200, { user: user ? publicUser(user) : null });
    return true;
  }
  if (!user) {
    return bad(res, 401, 'Войдите в аккаунт'), true;
  }

  if (pathname === '/api/notes' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    const rows = q
      ? db.prepare(`SELECT id, title, text, created_at, updated_at FROM notes WHERE user_id = ? AND (title LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\') ORDER BY updated_at DESC`).all(user.id, `%${escapeLike(q)}%`, `%${escapeLike(q)}%`) as Record<string, unknown>[]
      : db.prepare('SELECT id, title, text, created_at, updated_at FROM notes WHERE user_id = ? ORDER BY updated_at DESC').all(user.id) as Record<string, unknown>[];
    json(res, 200, { notes: rows.map(noteFromRow) });
    return true;
  }
  if (pathname === '/api/notes' && method === 'POST') {
    await handleCreateNote(req, res, user);
    return true;
  }
  const noteMatch = /^\/api\/notes\/([^/]+)$/.exec(pathname);
  if (noteMatch) {
    const id = decodeURIComponent(noteMatch[1]);
    if (method === 'GET') {
      const note = getOwnedNote(user, id);
      if (!note) return bad(res, 404, 'Заметка не найдена'), true;
      json(res, 200, { note });
      return true;
    }
    if (method === 'PATCH') {
      await handleUpdateNote(req, res, user, id);
      return true;
    }
    if (method === 'DELETE') {
      const existing = getOwnedNote(user, id);
      if (!existing) return bad(res, 404, 'Заметка не найдена'), true;
      db.prepare('DELETE FROM notes WHERE id = ? AND user_id = ?').run(id, user.id);
      json(res, 200, { ok: true });
      return true;
    }
  }

  if (pathname === '/api/attachments' && method === 'GET') {
    const rows = db.prepare('SELECT id, filename, mime, size, kind, created_at FROM attachments WHERE user_id = ? ORDER BY created_at DESC').all(user.id) as Record<string, unknown>[];
    json(res, 200, { attachments: rows.map(attachmentFromRow) });
    return true;
  }
  if (pathname === '/api/attachments' && method === 'POST') {
    await handleUpload(req, res, user);
    return true;
  }
  const attachmentMatch = /^\/api\/attachments\/([^/]+)$/.exec(pathname);
  if (attachmentMatch && method === 'DELETE') {
    const id = decodeURIComponent(attachmentMatch[1]);
    const row = db.prepare('SELECT storage_path FROM attachments WHERE id = ? AND user_id = ?').get(id, user.id) as { storage_path: string } | undefined;
    if (!row) return bad(res, 404, 'Файл не найден'), true;
    db.prepare('DELETE FROM attachments WHERE id = ? AND user_id = ?').run(id, user.id);
    unlink(row.storage_path, () => undefined);
    json(res, 200, { ok: true });
    return true;
  }
  const fileMatch = /^\/api\/files\/([^/]+)$/.exec(pathname);
  if (fileMatch && (method === 'GET' || method === 'HEAD')) {
    serveAttachment(req, res, user, decodeURIComponent(fileMatch[1]));
    return true;
  }

  bad(res, 404, 'API route not found');
  return true;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function serveStatic(req: IncomingMessage, res: ServerResponse, url: URL): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.statusCode = 405;
    res.end();
    return;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    res.statusCode = 400;
    res.end();
    return;
  }
  if (pathname === '/') pathname = '/index.html';
  const candidate = path.resolve(PUBLIC_DIR, `.${pathname}`);
  if (!candidate.startsWith(PUBLIC_DIR + path.sep)) {
    res.statusCode = 403;
    res.end();
    return;
  }
  let target = candidate;
  if (!existsSync(target) || statSync(target).isDirectory()) {
    if (path.extname(pathname) === '') target = path.join(PUBLIC_DIR, 'index.html');
    else {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
  }
  if (!existsSync(target)) {
    res.statusCode = 503;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end('Client is not built yet. Run npm run build.');
    return;
  }
  const ext = path.extname(target).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', target.endsWith('sw.js') || target.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600');
  const size = statSync(target).size;
  res.setHeader('Content-Length', String(size));
  if (req.method === 'HEAD') { res.end(); return; }
  createReadStream(target).pipe(res);
}

const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
  try {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    if (url.pathname.startsWith('/api/')) {
      const handled = await routeApi(req, res, url);
      if (!handled && !res.writableEnded) bad(res, 404, 'API route not found');
      return;
    }
    serveStatic(req, res, url);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) bad(res, 500, 'Внутренняя ошибка сервера');
    else res.end();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Lava Cloud API listening on http://127.0.0.1:${PORT}`);
  console.log(`Public dir: ${PUBLIC_DIR}`);
  console.log(`Data dir: ${DATA_DIR}`);
});
