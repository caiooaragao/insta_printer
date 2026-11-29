import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlignmentType, Document, ImageRun, Packer, Paragraph } from 'docx';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { assertShortcodeDates, parseProfileUrl, printProfilePosts, assertRange, proxyStatus, igAuthStatus, warmInstagramSession } from './instagram.mjs';

sharp.cache(false);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const INDEX = path.join(ROOT, 'index.html');
const PRINTS_DIR = path.join(ROOT, 'prints');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const APP_PASSWORD = process.env.APP_PASSWORD || '';
const ACCESS_COOKIE = 'alice_access';
const ACCESS_TOKEN = APP_PASSWORD
  ? createHmac('sha256', APP_PASSWORD).update('alice-helper').digest('hex')
  : '';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const CAN_REVEAL = process.platform === 'darwin';
const PRINT_TTL_MS = envMs('PRINT_TTL_MS', 10 * 60 * 1000);
const PRINT_EXPORT_GRACE_MS = envMs('PRINT_EXPORT_GRACE_MS', 60 * 1000);

function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

assertShortcodeDates();

const jobs = new Map();
const lastUsed = new Map();
const exportCleanups = new Map();
let running = false;
let runningUsername = '';

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}`);
    if (req.method === 'GET' && url.pathname === '/') {
      await serveFile(res, INDEX, 'text/html; charset=utf-8');
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
      sendJson(res, 200, {
        reveal: CAN_REVEAL,
        auth: Boolean(APP_PASSWORD),
        unlocked: isUnlocked(req),
        igLogin: igAuthStatus().enabled,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/access') {
      await unlockApp(req, res);
      return;
    }
    if (APP_PASSWORD && !isUnlocked(req) && (url.pathname.startsWith('/api/') || url.pathname.startsWith('/prints/'))) {
      sendJson(res, 401, { error: 'Informe a senha de acesso.' });
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/prints/')) {
      await servePrint(res, url.pathname);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/prints') {
      await startJob(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/jobs/')) {
      await serveJobRoute(res, url.pathname.slice('/api/jobs/'.length));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/reveal') {
      await revealFolder(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/prints/delete') {
      await deletePrint(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/export') {
      await exportPrints(req, res);
      return;
    }
    sendJson(res, 404, { error: 'Não encontrado.' });
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, 500, { error: 'Erro no servidor.' });
  }
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? '0.0.0.0' : HOST;
  console.log(`Servidor em http://${shown}:${PORT}`);
  const proxy = proxyStatus();
  if (proxy.enabled) {
    console.log(`Proxy residencial DataImpulse: ${proxy.server} (país ${proxy.country}${proxy.anonymous ? ', anônimo' : ''})`);
  } else {
    console.warn('Sem PROXY_USERNAME/PROXY_PASSWORD. O Instagram vê o IP desta máquina, não o proxy dos EUA.');
  }
  const ig = igAuthStatus();
  if (ig.enabled) {
    console.log(`Login do Instagram configurado (@${ig.username}). A sessão fica em .ig-session.`);
    warmInstagramSession().catch((error) => console.error(error));
  } else {
    console.warn('Sem IG_USERNAME/IG_PASSWORD. O Instagram só entrega os posts mais recentes do perfil.');
  }
  if (!APP_PASSWORD) {
    console.warn('APP_PASSWORD não definido. Qualquer um com a URL pode disparar buscas neste servidor.');
  }
  const openLocal = process.platform === 'darwin' && process.env.NO_OPEN !== '1' && process.env.OPEN !== '0';
  if (openLocal) execFile('open', [`http://127.0.0.1:${PORT}`]);
  sweepExpiredPrints().catch((error) => console.error(error));
});

setInterval(() => {
  sweepExpiredPrints().catch((error) => console.error(error));
}, 30_000).unref();

async function startJob(req, res) {
  const body = await readJson(req);
  let profile;
  try {
    profile = parseProfileUrl(body.url);
    assertRange(body.since, body.until);
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return;
  }
  if (running) {
    sendJson(res, 409, { error: 'Já tem uma busca em andamento.' });
    return;
  }

  running = true;
  runningUsername = profile.username;
  cancelExportCleanup(profile.username);
  touchPrints(profile.username);
  const job = {
    id: randomUUID(),
    phase: 'opening',
    message: 'Listando os posts públicos…',
    username: profile.username,
    folder: '',
    posts: [],
  };
  jobs.set(job.id, job);
  while (jobs.size > 15) jobs.delete(jobs.keys().next().value);

  const outDir = path.join(PRINTS_DIR, profile.username);
  printProfilePosts({
    profileUrl: body.url,
    since: body.since,
    until: body.until,
    outDir,
    onUpdate(snapshot) {
      job.phase = snapshot.phase;
      job.message = snapshot.message;
      job.username = snapshot.username;
      job.folder = snapshot.folder;
      job.posts = snapshot.posts;
      if (snapshot.username) touchPrints(snapshot.username);
    },
  }).catch((error) => {
    console.error(error);
    job.phase = 'error';
    job.message = publicError(error);
  }).finally(() => {
    running = false;
    runningUsername = '';
  });

  sendJson(res, 200, { id: job.id });
}

async function serveJobRoute(res, rest) {
  const [id, extra] = rest.split('/');
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    sendJson(res, 404, { error: 'Busca não encontrada.' });
    return;
  }
  const job = jobs.get(id);
  if (!job) {
    sendJson(res, 404, { error: 'Busca não encontrada.' });
    return;
  }
  if (extra) {
    sendJson(res, 404, { error: 'Não encontrado.' });
    return;
  }
  sendJson(res, 200, publicJob(job));
}

function publicJob(job) {
  return {
    id: job.id,
    phase: job.phase,
    message: job.message,
    username: job.username,
    folder: job.folder,
    posts: job.posts,
  };
}

function isUnlocked(req) {
  if (!APP_PASSWORD) return true;
  const header = req.headers.cookie || '';
  const match = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${ACCESS_COOKIE}=`));
  if (!match) return false;
  return match.slice(ACCESS_COOKIE.length + 1) === ACCESS_TOKEN;
}

async function unlockApp(req, res) {
  if (!APP_PASSWORD) {
    sendJson(res, 200, { ok: true });
    return;
  }
  const body = await readJson(req);
  if (String(body.password || '') !== APP_PASSWORD) {
    sendJson(res, 401, { error: 'Senha incorreta.' });
    return;
  }
  const cookie = [
    `${ACCESS_COOKIE}=${ACCESS_TOKEN}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=2592000',
  ];
  if (COOKIE_SECURE) cookie.push('Secure');
  res.setHeader('Set-Cookie', cookie.join('; '));
  sendJson(res, 200, { ok: true });
}

async function revealFolder(req, res) {
  const body = await readJson(req);
  const username = typeof body.username === 'string' ? body.username : '';
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username) || username.includes('..')) {
    sendJson(res, 400, { error: 'Pasta inválida.' });
    return;
  }
  const dir = path.resolve(PRINTS_DIR, username);
  if (!dir.startsWith(`${PRINTS_DIR}${path.sep}`)) {
    sendJson(res, 400, { error: 'Pasta inválida.' });
    return;
  }
  try {
    await stat(dir);
  } catch {
    sendJson(res, 404, { error: 'A pasta ainda não existe.' });
    return;
  }
  if (!CAN_REVEAL) {
    sendJson(res, 400, { error: 'Abrir a pasta só funciona neste computador, não na VPS.' });
    return;
  }
  execFile('open', [dir]);
  touchPrints(username);
  sendJson(res, 200, { ok: true });
}

async function deletePrint(req, res) {
  const body = await readJson(req);
  const located = locatePrint(body.username, body.file);
  if (!located) {
    sendJson(res, 400, { error: 'Print inválido.' });
    return;
  }
  try {
    await unlink(located.file);
  } catch (error) {
    if (error.code !== 'ENOENT') {
      sendJson(res, 500, { error: 'Não consegui apagar o print.' });
      return;
    }
  }
  await dropFromManifest(located.dir, located.name).catch(() => {});
  await removeDirIfEmpty(located.dir);
  touchPrints(body.username);
  sendJson(res, 200, { ok: true });
}

async function exportPrints(req, res) {
  const body = await readJson(req);
  const format = body.format === 'pdf' || body.format === 'docx' ? body.format : '';
  const files = Array.isArray(body.files) ? body.files : [];
  if (!format || files.length === 0 || files.length > 80) {
    sendJson(res, 400, { error: 'Escolha pelo menos um print para exportar.' });
    return;
  }

  const paths = [];
  for (const file of files) {
    const located = locatePrint(body.username, file);
    if (!located) {
      sendJson(res, 400, { error: 'Um dos prints é inválido.' });
      return;
    }
    try {
      await stat(located.file);
    } catch {
      sendJson(res, 404, { error: 'Um dos prints já foi apagado.' });
      return;
    }
    paths.push(located.file);
  }

  const started = Date.now();
  const buffer = format === 'pdf' ? await buildPdf(paths) : await buildDocx(paths);
  console.log(`Export ${format}: ${paths.length} prints, ${Math.round(buffer.length / 1024)} KB, ${Date.now() - started} ms`);
  const username = String(body.username).replace(/[^A-Za-z0-9._-]/g, '') || 'instagram';
  const type = format === 'pdf'
    ? 'application/pdf'
    : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': buffer.length,
    'Content-Disposition': `attachment; filename="prints-${username}.${format}"`,
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
  touchPrints(body.username);
  scheduleExportCleanup(body.username, files);
}

function touchPrints(username) {
  if (typeof username !== 'string' || !username) return;
  lastUsed.set(username, Date.now());
}

function cancelExportCleanup(username) {
  const pending = exportCleanups.get(username);
  if (!pending) return;
  clearTimeout(pending.timer);
  exportCleanups.delete(username);
}

function scheduleExportCleanup(username, files) {
  const previous = exportCleanups.get(username);
  const names = new Set(previous?.files || []);
  for (const file of files) names.add(file);
  if (previous) clearTimeout(previous.timer);
  const timer = setTimeout(() => {
    exportCleanups.delete(username);
    removeExportedPrints(username, [...names]).catch((error) => console.error(error));
  }, PRINT_EXPORT_GRACE_MS);
  exportCleanups.set(username, { files: names, timer });
}

async function removeExportedPrints(username, files) {
  if (username === runningUsername) return;
  for (const file of files) {
    const located = locatePrint(username, file);
    if (!located) continue;
    await unlink(located.file).catch(() => {});
    await dropFromManifest(located.dir, located.name).catch(() => {});
  }
  await removeDirIfEmpty(path.resolve(PRINTS_DIR, username));
}

async function removeDirIfEmpty(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  if (names.some((name) => name.endsWith('.png'))) return;
  await rm(dir, { recursive: true, force: true });
  lastUsed.delete(path.basename(dir));
}

async function sweepExpiredPrints() {
  let entries;
  try {
    entries = await readdir(PRINTS_DIR, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const username = entry.name;
    if (username === runningUsername) continue;
    const dir = path.resolve(PRINTS_DIR, username);
    if (!dir.startsWith(`${PRINTS_DIR}${path.sep}`)) continue;
    let used = lastUsed.get(username);
    if (used == null) {
      try {
        used = (await stat(dir)).mtimeMs;
        lastUsed.set(username, used);
      } catch {
        continue;
      }
    }
    if (now - used < PRINT_TTL_MS) continue;
    cancelExportCleanup(username);
    await rm(dir, { recursive: true, force: true });
    lastUsed.delete(username);
  }
}

function locatePrint(username, file) {
  if (typeof username !== 'string' || typeof file !== 'string') return null;
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username) || username.includes('..')) return null;
  if (!/^\d{4}-\d{2}-\d{2}_[A-Za-z0-9_-]+\.png$/.test(file)) return null;
  const dir = path.resolve(PRINTS_DIR, username);
  if (!dir.startsWith(`${PRINTS_DIR}${path.sep}`)) return null;
  const full = path.resolve(dir, file);
  if (!full.startsWith(`${dir}${path.sep}`)) return null;
  return { dir, file: full, name: file };
}

async function dropFromManifest(dir, file) {
  const manifestPath = path.join(dir, 'manifest.json');
  const payload = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!Array.isArray(payload.posts)) return;
  payload.posts = payload.posts.filter((post) => post.file !== file);
  await writeFile(manifestPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const links = payload.posts.map((post) => post.url).filter(Boolean);
  await writeFile(path.join(dir, 'links.txt'), links.length ? `${links.join('\n')}\n` : '', 'utf8');
}

function fitBox(width, height, maxWidth, maxHeight) {
  let nextWidth = maxWidth;
  let nextHeight = height * (nextWidth / width);
  if (nextHeight > maxHeight) {
    nextHeight = maxHeight;
    nextWidth = width * (nextHeight / height);
  }
  return { width: nextWidth, height: nextHeight };
}

async function mapLimited(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  }
  const workers = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

async function loadPrintImage(file, maxWidth, maxHeight) {
  const meta = await sharp(file).metadata();
  const width = meta.width || 1;
  const height = meta.height || 1;
  const box = fitBox(width, height, maxWidth, maxHeight);
  let pipeline = sharp(file, { sequentialRead: true }).resize({
    width: Math.max(1, Math.round(box.width * 2)),
    height: Math.max(1, Math.round(box.height * 2)),
    fit: 'inside',
    withoutEnlargement: true,
  });
  if (meta.hasAlpha) pipeline = pipeline.flatten({ background: '#000000' });
  const data = await pipeline.jpeg({ quality: 84, chromaSubsampling: '4:4:4', progressive: false }).toBuffer();
  return { data, box };
}

async function buildPdf(files) {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 36;
  const gap = 18;
  const maxWidth = pageWidth - margin * 2;
  const maxHeight = pageHeight - margin * 2;
  const prepared = await mapLimited(files, 2, (file) => loadPrintImage(file, maxWidth, maxHeight));
  const pdf = await PDFDocument.create();
  let page = pdf.addPage([pageWidth, pageHeight]);
  let cursor = pageHeight - margin;

  for (const item of prepared) {
    const image = await pdf.embedJpg(item.data);
    const box = item.box;
    if (cursor - box.height < margin) {
      page = pdf.addPage([pageWidth, pageHeight]);
      cursor = pageHeight - margin;
    }
    cursor -= box.height;
    page.drawImage(image, {
      x: (pageWidth - box.width) / 2,
      y: cursor,
      width: box.width,
      height: box.height,
    });
    cursor -= gap;
  }

  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

async function buildDocx(files) {
  const maxWidth = 680;
  const maxHeight = 980;
  const prepared = await mapLimited(files, 2, (file) => loadPrintImage(file, maxWidth, maxHeight));
  const children = [];
  for (const item of prepared) {
    const box = item.box;
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 280 },
      children: [
        new ImageRun({
          type: 'jpg',
          data: item.data,
          transformation: {
            width: Math.max(1, Math.round(box.width)),
            height: Math.max(1, Math.round(box.height)),
          },
          altText: { description: 'Print do Instagram' },
        }),
      ],
    }));
  }

  const document = new Document({
    sections: [{
      properties: {
        page: {
          size: { width: 11906, height: 16838 },
          margin: { top: 720, bottom: 720, left: 720, right: 720 },
        },
      },
      children,
    }],
  });
  return Packer.toBuffer(document);
}

async function servePrint(res, pathname) {
  const match = pathname.match(/^\/prints\/([A-Za-z0-9._]{1,30})\/(\d{4}-\d{2}-\d{2}_[A-Za-z0-9_-]+\.png)$/);
  if (!match || match[1].includes('..')) {
    sendJson(res, 404, { error: 'Print não encontrado.' });
    return;
  }
  const file = path.resolve(PRINTS_DIR, match[1], match[2]);
  if (!file.startsWith(`${path.resolve(PRINTS_DIR, match[1])}${path.sep}`)) {
    sendJson(res, 404, { error: 'Print não encontrado.' });
    return;
  }
  try {
    await stat(file);
  } catch {
    sendJson(res, 404, { error: 'Print não encontrado.' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Cache-Control': 'no-store',
  });
  createReadStream(file).pipe(res);
  touchPrints(match[1]);
}

async function serveFile(res, file, type) {
  const data = await readFile(file);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function sendJson(res, status, body) {
  const raw = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': raw.length,
    'Cache-Control': 'no-store',
  });
  res.end(raw);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 20000) throw new Error('Pedido grande demais.');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('JSON inválido.');
  }
}

function publicError(error) {
  const message = String(error?.message || '');
  if (message && message.length < 280 && !message.includes('\n') && !message.startsWith('page.')) {
    return message;
  }
  return 'Não consegui concluir os prints.';
}
