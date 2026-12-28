import { spawn } from 'node:child_process';
import { cpSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.join(root, 'tests', '.tmp-data');
const port = 19077;
const base = `http://127.0.0.1:${port}`;
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const server = spawn(process.execPath, ['server/dist/index.js'], {
  cwd: root,
  env: { ...process.env, PORT: String(port), LAVA_DATA_DIR: dataDir, LAVA_PUBLIC_DIR: path.join(root, 'server', 'public') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (chunk) => { serverLog += String(chunk); });
server.stderr.on('data', (chunk) => { serverLog += String(chunk); });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (name, ok, detail = '') => {
  if (!ok) { console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`); process.exitCode = 1; }
  else console.log(`ok ${name}`);
};
async function waitForServer() {
  for (let i = 0; i < 80; i += 1) {
    try { const r = await fetch(`${base}/api/health`); if (r.ok) return true; } catch {}
    await sleep(100);
  }
  throw new Error(`server did not start: ${serverLog}`);
}
function getCookie(response) {
  const rows = response.headers.getSetCookie ? response.headers.getSetCookie() : [response.headers.get('set-cookie') || ''];
  const raw = rows.find((v) => v.startsWith('lava_session='));
  return raw ? raw.split(';')[0] : '';
}
async function call(pathname, { method = 'GET', body, cookie = '' } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (typeof body === 'string') headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${pathname}`, { method, headers, body });
  const text = await response.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: response.status, data, headers: response.headers, cookie: getCookie(response) };
}

try {
  await waitForServer();
  check('health', (await call('/api/health')).data?.ok === true);

  const reg1 = await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email: 'andrey@example.com', password: 'secret123', name: 'Андрей' }) });
  check('register user 1', reg1.status === 201 && Boolean(reg1.cookie), `${reg1.status}`);
  const cookie1 = reg1.cookie;

  const note = await call('/api/notes', { method: 'POST', cookie: cookie1, body: JSON.stringify({ title: 'Первая заметка', text: 'Привет, Lava Cloud!' }) });
  check('create note', note.status === 201 && note.data.note?.title === 'Первая заметка');
  const noteId = note.data.note.id;

  const search = await call('/api/notes?q=' + encodeURIComponent('Lava'), { cookie: cookie1 });
  check('search finds note', search.status === 200 && search.data.notes.length === 1 && search.data.notes[0].id === noteId);
  const emptySearch = await call('/api/notes?q=' + encodeURIComponent('нет-такого'), { cookie: cookie1 });
  check('search miss is empty', emptySearch.status === 200 && emptySearch.data.notes.length === 0);

  const patched = await call(`/api/notes/${noteId}`, { method: 'PATCH', cookie: cookie1, body: JSON.stringify({ title: 'Обновлённая заметка', text: 'Новый текст' }) });
  check('update note', patched.status === 200 && patched.data.note.title === 'Обновлённая заметка' && patched.data.note.text === 'Новый текст');

  // Upload a tiny valid 1x1 PNG.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const form = new FormData();
  form.append('file', new File([png], 'photo.png', { type: 'image/png' }));
  const upload = await call('/api/attachments', { method: 'POST', cookie: cookie1, body: form });
  check('upload photo', upload.status === 201 && upload.data.attachment?.kind === 'image' && upload.data.attachment?.size === png.length, `${upload.status}`);
  const fileId = upload.data.attachment.id;
  const list = await call('/api/attachments', { cookie: cookie1 });
  check('list attachments', list.status === 200 && list.data.attachments.length === 1 && list.data.attachments[0].id === fileId);

  const fileResponse = await fetch(`${base}/api/files/${fileId}`, { headers: { cookie: cookie1 } });
  const fileBytes = Buffer.from(await fileResponse.arrayBuffer());
  check('download photo', fileResponse.status === 200 && fileResponse.headers.get('content-type') === 'image/png' && fileBytes.equals(png));
  const rangeResponse = await fetch(`${base}/api/files/${fileId}`, { headers: { cookie: cookie1, range: 'bytes=0-7' } });
  check('range video/photo request', rangeResponse.status === 206 && rangeResponse.headers.get('content-range') === `bytes 0-7/${png.length}` && (await rangeResponse.arrayBuffer()).byteLength === 8);

  const reg2 = await call('/api/auth/register', { method: 'POST', body: JSON.stringify({ email: 'other@example.com', password: 'secret456' }) });
  check('register user 2', reg2.status === 201 && Boolean(reg2.cookie));
  const cookie2 = reg2.cookie;
  const list2 = await call('/api/notes', { cookie: cookie2 });
  check('user 2 has separate notes', list2.status === 200 && list2.data.notes.length === 0);
  const crossNote = await call(`/api/notes/${noteId}`, { cookie: cookie2 });
  check('user 2 cannot read user 1 note', crossNote.status === 404);
  const crossFile = await fetch(`${base}/api/files/${fileId}`, { headers: { cookie: cookie2 } });
  check('user 2 cannot read user 1 photo', crossFile.status === 404);
  const crossDelete = await call(`/api/attachments/${fileId}`, { method: 'DELETE', cookie: cookie2 });
  check('user 2 cannot delete user 1 photo', crossDelete.status === 404);

  const del = await call(`/api/notes/${noteId}`, { method: 'DELETE', cookie: cookie1 });
  check('delete own note', del.status === 200 && (await call('/api/notes', { cookie: cookie1 })).data.notes.length === 0);
  const delFile = await call(`/api/attachments/${fileId}`, { method: 'DELETE', cookie: cookie1 });
  check('delete own file', delFile.status === 200 && (await call('/api/attachments', { cookie: cookie1 })).data.attachments.length === 0);

  const logout = await call('/api/auth/logout', { method: 'POST', cookie: cookie1 });
  check('logout', logout.status === 200);
  const meAfter = await call('/api/auth/me', { cookie: cookie1 });
  check('logged out cookie is invalid', meAfter.status === 200 && meAfter.data.user === null);

  console.log(JSON.stringify({ checks: 'done', port, dataDir, serverLog: serverLog.trim() }, null, 2));
} catch (error) {
  console.error(error);
  console.error(serverLog);
  process.exitCode = 1;
} finally {
  server.kill();
  await new Promise((resolve) => server.once('exit', resolve));
}
