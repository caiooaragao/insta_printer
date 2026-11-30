import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlignmentType, Document, ExternalHyperlink, ImageRun, Packer, Paragraph, TextRun, UnderlineType } from 'docx';
import { PDFDocument, PDFString, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { assertShortcodeDates, parseProfileUrl, printProfilePosts, assertRange, proxyStatus, igAuthStatus, submitIgCode } from './instagram.mjs';

sharp.cache(false);
sharp.concurrency(1);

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
const PRINT_TTL_MS = envMs('PRINT_TTL_MS', 60 * 60 * 1000);
const EXPORT_DIR = path.join(tmpdir(), 'alice-helper-exports');
const MAX_PRINT_PIXELS = 80_000_000;

function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

assertShortcodeDates();

const jobs = new Map();
const heldUntil = new Map();
const exporting = new Map();
const releaseAfter = new Set();
const exportJobs = new Map();
let exportQueue = Promise.resolve();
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
    if (req.method === 'POST' && /^\/api\/jobs\/[0-9a-f-]{36}\/code$/i.test(url.pathname)) {
      await submitJobCode(req, res, url.pathname.slice('/api/jobs/'.length, -'/code'.length));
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
    if (req.method === 'POST' && url.pathname === '/api/prints/release') {
      await releasePrints(req, res);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/export') {
      await exportPrints(req, res);
      return;
    }
    if (req.method === 'GET' && url.pathname.startsWith('/api/exports/')) {
      await serveExport(res, url.pathname.slice('/api/exports/'.length));
      return;
    }
    sendJson(res, 404, { error: 'Não encontrado.' });
  } catch (error) {
    console.error(error);
    if (!res.headersSent) sendJson(res, 500, { error: safeExportError(error) });
  }
});

server.requestTimeout = 0;
server.timeout = 0;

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
    console.log(`Login do Instagram configurado (@${ig.username}). A entrada acontece ao buscar. A sessão fica em .ig-session.`);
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

  if (exporting.has(profile.username) || exporting.has(body.previous)) {
    sendJson(res, 409, { error: 'Ainda estou gerando o arquivo da busca anterior.' });
    return;
  }

  running = true;
  runningUsername = profile.username;
  try {
    await removePrintFolder(body.previous);
    if (body.previous !== profile.username) await removePrintFolder(profile.username);
  } catch (error) {
    running = false;
    runningUsername = '';
    throw error;
  }
  holdPrints(profile.username);
  const job = {
    id: randomUUID(),
    phase: 'opening',
    message: 'Listando os posts públicos…',
    username: profile.username,
    folder: '',
    posts: [],
    challenge: null,
    challengeNote: '',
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
      job.challenge = snapshot.challenge || null;
      job.challengeNote = snapshot.challengeNote || '';
      if (snapshot.username) holdPrints(snapshot.username);
    },
  }).catch((error) => {
    console.error(error);
    job.phase = 'error';
    job.message = publicError(error);
    job.challenge = null;
    job.challengeNote = '';
  }).finally(async () => {
    const username = profile.username;
    if (releaseAfter.has(username)) {
      releaseAfter.delete(username);
      await removePrintFolder(username);
    }
    running = false;
    if (runningUsername === username) runningUsername = '';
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
    challenge: job.challenge || null,
    challengeNote: job.challengeNote || '',
  };
}

async function submitJobCode(req, res, id) {
  const job = jobs.get(id);
  if (!job) {
    sendJson(res, 404, { error: 'Busca não encontrada.' });
    return;
  }
  if (job.phase === 'done' || job.phase === 'error') {
    sendJson(res, 409, { error: 'Essa busca já terminou.' });
    return;
  }
  if (job.challenge !== 'code' && job.challenge !== 'review') {
    sendJson(res, 409, { error: 'O Instagram não está pedindo código agora.' });
    return;
  }
  const body = await readJson(req);
  try {
    submitIgCode(body.code);
  } catch (error) {
    sendJson(res, 400, { error: error.message });
    return;
  }
  job.challengeNote = '';
  job.message = 'Colocando o código no Instagram…';
  sendJson(res, 200, { ok: true });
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
  sendJson(res, 200, { ok: true });
}

async function releasePrints(req, res) {
  const body = await readJson(req);
  const username = typeof body.username === 'string' ? body.username : '';
  if (!printUsername(username)) {
    sendJson(res, 400, { error: 'Pasta inválida.' });
    return;
  }
  if (username === runningUsername || exporting.has(username)) {
    releaseAfter.add(username);
    sendJson(res, 200, { ok: true });
    return;
  }
  await removePrintFolder(username);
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

  const urls = Array.isArray(body.urls) ? body.urls : [];
  const items = [];
  for (let index = 0; index < files.length; index += 1) {
    const located = locatePrint(body.username, files[index]);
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
    items.push({
      file: located.file,
      name: located.name,
      dir: located.dir,
      url: cleanUrl(urls[index]),
    });
  }
  const manifest = await urlsByFile(items[0].dir);
  for (const item of items) {
    if (!item.url) item.url = manifest.get(item.name) || '';
  }

  const username = body.username;
  beginExport(username);
  const id = randomUUID();
  const downloadName = String(username).replace(/[^A-Za-z0-9._-]/g, '') || 'instagram';
  const job = {
    id,
    phase: 'working',
    error: '',
    format,
    type: format === 'pdf'
      ? 'application/pdf'
      : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    filename: `prints-${downloadName}.${format}`,
    path: '',
    size: 0,
  };
  exportJobs.set(id, job);
  enqueueExport(() => runExport(job, items, username));
  sendJson(res, 200, { id });
}

function enqueueExport(task) {
  const run = exportQueue.then(task, task);
  exportQueue = run.then(() => {}, () => {});
  return run;
}

async function runExport(job, items, username) {
  const started = Date.now();
  try {
    const buffer = job.format === 'pdf' ? await buildPdf(items) : await buildDocx(items);
    await mkdir(EXPORT_DIR, { recursive: true });
    const filePath = path.join(EXPORT_DIR, `${job.id}.${job.format}`);
    await writeFile(filePath, buffer);
    job.path = filePath;
    job.size = buffer.length;
    job.phase = 'done';
    console.log(`Export ${job.format}: ${items.length} prints, ${Math.round(buffer.length / 1024)} KB, ${Date.now() - started} ms`);
    const timer = setTimeout(() => {
      exportJobs.delete(job.id);
      unlink(filePath).catch(() => {});
    }, 10 * 60 * 1000);
    timer.unref();
  } catch (error) {
    console.error(error);
    job.phase = 'error';
    job.error = safeExportError(error);
  } finally {
    endExport(username);
    if (!exporting.has(username) && releaseAfter.has(username) && username !== runningUsername) {
      releaseAfter.delete(username);
      await removePrintFolder(username);
    }
  }
}

async function serveExport(res, rest) {
  const [id, extra] = rest.split('/');
  if (!/^[0-9a-f-]{36}$/i.test(id) || (extra && extra !== 'file')) {
    sendJson(res, 404, { error: 'Exportação não encontrada.' });
    return;
  }
  const job = exportJobs.get(id);
  if (!job) {
    sendJson(res, 404, { error: 'Exportação não encontrada.' });
    return;
  }
  if (!extra) {
    sendJson(res, 200, {
      phase: job.phase,
      error: job.error,
      url: job.phase === 'done' ? `/api/exports/${id}/file` : '',
    });
    return;
  }
  if (job.phase !== 'done' || !job.path) {
    sendJson(res, 404, { error: 'O arquivo ainda não está pronto.' });
    return;
  }
  res.writeHead(200, {
    'Content-Type': job.type,
    'Content-Length': job.size,
    'Content-Disposition': `attachment; filename="${job.filename}"`,
    'Cache-Control': 'no-store',
  });
  createReadStream(job.path).pipe(res);
}

function safeExportError(error) {
  const message = String(error?.message || '');
  if (/pixel limit|pixels/i.test(message) || message === 'Um dos prints é grande demais para o PDF.') {
    return 'Um dos prints é grande demais para o PDF.';
  }
  if (message && message.length < 180 && !message.includes('\n') && !/sharp|libvips|Input file/i.test(message)) {
    return message;
  }
  return 'Não consegui gerar o arquivo.';
}

function holdPrints(username) {
  if (typeof username !== 'string' || !username) return;
  heldUntil.set(username, Date.now() + PRINT_TTL_MS);
}

function beginExport(username) {
  exporting.set(username, (exporting.get(username) || 0) + 1);
}

function endExport(username) {
  const left = (exporting.get(username) || 1) - 1;
  if (left <= 0) exporting.delete(username);
  else exporting.set(username, left);
}

function printUsername(username) {
  return typeof username === 'string'
    && /^[A-Za-z0-9._]{1,30}$/.test(username)
    && !username.includes('..');
}

async function removePrintFolder(username) {
  if (!printUsername(username)) return;
  const dir = path.resolve(PRINTS_DIR, username);
  if (!dir.startsWith(`${PRINTS_DIR}${path.sep}`)) return;
  await rm(dir, { recursive: true, force: true });
  heldUntil.delete(username);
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
  heldUntil.delete(path.basename(dir));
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
    if (username === runningUsername || exporting.has(username)) continue;
    const dir = path.resolve(PRINTS_DIR, username);
    if (!dir.startsWith(`${PRINTS_DIR}${path.sep}`)) continue;
    let until = heldUntil.get(username);
    if (until == null) {
      try {
        until = (await stat(dir)).mtimeMs + PRINT_TTL_MS;
        heldUntil.set(username, until);
      } catch {
        continue;
      }
    }
    if (now < until) continue;
    await rm(dir, { recursive: true, force: true });
    heldUntil.delete(username);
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

async function loadPrintImage(file, maxWidth, maxHeight) {
  const meta = await sharp(file, { limitInputPixels: MAX_PRINT_PIXELS }).metadata();
  const width = meta.width || 1;
  const height = meta.height || 1;
  if (width * height > MAX_PRINT_PIXELS) {
    throw new Error('Um dos prints é grande demais para o PDF.');
  }
  const box = fitBox(width, height, maxWidth, maxHeight);
  let pipeline = sharp(file, { sequentialRead: true, limitInputPixels: MAX_PRINT_PIXELS }).resize({
    width: Math.max(1, Math.round(box.width * 2)),
    height: Math.max(1, Math.round(box.height * 2)),
    fit: 'inside',
    withoutEnlargement: true,
  });
  if (meta.hasAlpha) pipeline = pipeline.flatten({ background: '#000000' });
  const data = await pipeline.jpeg({ quality: 84, chromaSubsampling: '4:4:4', progressive: false }).toBuffer();
  return { data, box };
}

function cleanUrl(value) {
  if (typeof value !== 'string') return '';
  const raw = value.trim();
  if (!raw || raw.length > 500) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.toString();
  } catch {
    return '';
  }
}

async function urlsByFile(dir) {
  const map = new Map();
  try {
    const payload = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    for (const post of payload.posts || []) {
      const url = cleanUrl(post.url);
      if (post.file && url) map.set(post.file, url);
    }
  } catch {
    return map;
  }
  return map;
}

function wrapPdfLine(font, text, size, maxWidth) {
  const lines = [];
  let current = '';
  for (const char of text) {
    const next = current + char;
    if (current && font.widthOfTextAtSize(next, size) > maxWidth) {
      lines.push(current);
      current = char;
    } else {
      current = next;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [text];
}

function addPdfLink(page, pdf, x, y, width, height, url) {
  const annot = pdf.context.register(pdf.context.obj({
    Type: 'Annot',
    Subtype: 'Link',
    Rect: [x, y, x + width, y + height],
    Border: [0, 0, 0],
    A: {
      Type: 'Action',
      S: 'URI',
      URI: PDFString.of(url),
    },
  }));
  page.node.addAnnot(annot);
}

async function buildPdf(items) {
  const pageWidth = 595.28;
  const pageHeight = 841.89;
  const margin = 36;
  const gap = 18;
  const linkSize = 8;
  const linkLeading = 11;
  const maxWidth = pageWidth - margin * 2;
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  let page = pdf.addPage([pageWidth, pageHeight]);
  let cursor = pageHeight - margin;

  for (const item of items) {
    const linkText = item.url.replace(/[^\x20-\x7E]/g, '');
    const lines = linkText ? wrapPdfLine(font, linkText, linkSize, maxWidth) : [];
    const linkBlock = lines.length ? 8 + lines.length * linkLeading : 0;
    const loaded = await loadPrintImage(item.file, maxWidth, pageHeight - margin * 2 - linkBlock);
    const image = await pdf.embedJpg(loaded.data);
    const box = loaded.box;
    if (cursor - box.height - linkBlock < margin) {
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
    if (lines.length) {
      cursor -= 8;
      const top = cursor + linkSize;
      for (const line of lines) {
        const width = font.widthOfTextAtSize(line, linkSize);
        page.drawText(line, {
          x: (pageWidth - width) / 2,
          y: cursor - linkSize,
          size: linkSize,
          font,
          color: rgb(0.1, 0.27, 0.72),
        });
        cursor -= linkLeading;
      }
      addPdfLink(page, pdf, margin, cursor, maxWidth, top - cursor, item.url);
    }
    cursor -= gap;
  }

  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

async function buildDocx(items) {
  const maxWidth = 680;
  const maxHeight = 980;
  const children = [];
  for (const item of items) {
    const loaded = await loadPrintImage(item.file, maxWidth, item.url ? maxHeight - 36 : maxHeight);
    const box = loaded.box;
    children.push(new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: item.url ? 80 : 280 },
      children: [
        new ImageRun({
          type: 'jpg',
          data: loaded.data,
          transformation: {
            width: Math.max(1, Math.round(box.width)),
            height: Math.max(1, Math.round(box.height)),
          },
          altText: { description: 'Print do Instagram' },
        }),
      ],
    }));
    if (item.url) {
      children.push(new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 280 },
        children: [
          new ExternalHyperlink({
            link: item.url,
            children: [
              new TextRun({
                text: item.url,
                style: 'Hyperlink',
                underline: { type: UnderlineType.SINGLE },
                color: '1A45B8',
                size: 18,
              }),
            ],
          }),
        ],
      }));
    }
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
    if (size > 200_000) throw new Error('Pedido grande demais.');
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
