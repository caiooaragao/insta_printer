import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
loadDotEnv(ROOT);

const IG_EPOCH = 1314220021721n;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const SESSION_DIR = path.join(ROOT, '.ig-session');
const SESSION_FILE = path.join(SESSION_DIR, 'state.json');
const PROXY_SESSID_FILE = path.join(SESSION_DIR, 'proxy-sessid');

const RESERVED = new Set([
  'p', 'reel', 'reels', 'stories', 'explore', 'accounts', 'direct', 'about', 'legal',
]);

export function assertShortcodeDates() {
  const key = millisToDateKey(shortcodeToMillis('DcBliNeERWj'));
  if (key !== '2026-08-14') {
    throw new Error('A leitura da data pelo link do post falhou na checagem interna.');
  }
}

export function parseProfileUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('Cole o link do perfil do Instagram.');
  }
  let text = raw.trim();
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`;

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('Esse link não é válido.');
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'instagram.com' && host !== 'm.instagram.com') {
    throw new Error('O link precisa ser de um perfil do Instagram.');
  }

  const parts = url.pathname.split('/').filter(Boolean);
  const username = parts[0] || '';
  if (!username || RESERVED.has(username.toLowerCase())) {
    throw new Error('Cole o link do perfil, por exemplo https://www.instagram.com/aguidavidojeje/');
  }
  if (!/^[A-Za-z0-9._]{1,30}$/.test(username) || username.includes('..')) {
    throw new Error('Não reconheci o usuário nesse link.');
  }

  return {
    username,
    profileUrl: `https://www.instagram.com/${username}/?hl=pt-br`,
  };
}

export function assertRange(since, until) {
  if (typeof since !== 'string' || !isRealDate(since)) {
    throw new Error('Escolha a data inicial.');
  }
  if (typeof until !== 'string' || !isRealDate(until)) {
    throw new Error('Escolha a data final.');
  }
  if (since < '2010-10-06') {
    throw new Error('Escolha uma data a partir de outubro de 2010.');
  }
  const today = todayInSaoPaulo();
  if (since > today || until > today) {
    throw new Error('As datas não podem ser no futuro.');
  }
  if (until < since) {
    throw new Error('A data final precisa ser igual ou posterior à inicial.');
  }
}

export function todayInSaoPaulo() {
  return millisToDateKey(Date.now());
}

export function formatDateKey(key) {
  const [year, month, day] = key.split('-').map(Number);
  return new Intl.DateTimeFormat('pt-BR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, day)));
}

export async function printProfilePosts({ profileUrl, since, until, outDir, onUpdate }) {
  const { username, profileUrl: normalized } = parseProfileUrl(profileUrl);
  assertRange(since, until);
  await mkdir(outDir, { recursive: true });

  const state = {
    phase: 'opening',
    message: 'Listando os posts públicos…',
    username,
    folder: path.relative(ROOT, outDir),
    posts: [],
    approveWaitMs: approveWaitMs(),
    challenge: null,
    challengeNote: '',
  };
  const touch = () => onUpdate({
    phase: state.phase,
    message: state.message,
    username: state.username,
    folder: state.folder,
    posts: state.posts.map((post) => ({ ...post })),
    challenge: state.challenge,
    challengeNote: state.challengeNote,
  });
  touch();

  let browser;
  let context;
  let loggedIn = false;
  try {
    const opened = await openInstagram(state, touch);
    browser = opened.browser;
    context = opened.context;
    loggedIn = opened.loggedIn;
    const { page, api } = opened;

    state.phase = 'scanning';
    state.message = `Lendo o perfil @${username}…`;
    touch();

    const { posts: found, reachedStart } = await collectPosts(page, normalized, since, until, state, touch, loggedIn);
    if (found.length === 0) {
      state.phase = 'done';
      state.message = !loggedIn && !reachedStart
        ? `Nenhum post entre ${formatDateKey(since)} e ${formatDateKey(until)}. Sem login o Instagram só mostra o começo do feed.`
        : `Nenhum post entre ${formatDateKey(since)} e ${formatDateKey(until)}.`;
      touch();
      await writeManifest(outDir, { username, since, until, posts: [] });
      return;
    }

    state.posts = found.map((post) => ({
      shortcode: post.shortcode,
      url: publicPostUrl(post),
      date: post.date,
      dateLabel: formatDateKey(post.date),
      image: null,
      error: null,
    }));
    const gap = feedGap(reachedStart, loggedIn, found[0].date);
    state.phase = 'shooting';
    state.message = `Achei ${found.length} ${found.length === 1 ? 'post' : 'posts'}. Tirando os prints…${gap}`;
    touch();
    console.log(state.posts.map((post) => `${post.date}  ${post.url}`).join('\n'));

    const shotPage = await context.newPage();
    let consecutiveFails = 0;
    for (let index = 0; index < found.length; index += 1) {
      const post = found[index];
      const card = state.posts[index];
      state.message = `Print ${index + 1} de ${found.length} — ${card.dateLabel}`;
      touch();
      try {
        const fileName = `${post.date}_${post.shortcode}.png`;
        const saved = await shootPost(shotPage, post, username, path.join(outDir, fileName), api);
        if (saved) card.image = `/prints/${username}/${fileName}?v=${Date.now()}`;
        else card.error = 'Não deu para montar o print desse post.';
      } catch (error) {
        console.error(post.shortcode, error);
        card.error = 'Não deu para abrir esse post.';
      }

      if (card.error) {
        consecutiveFails += 1;
        if (consecutiveFails >= 5) {
          throw new Error('O Instagram parou de entregar os posts. Os prints já feitos foram salvos.');
        }
      } else {
        consecutiveFails = 0;
      }
      touch();
      await shotPage.waitForTimeout(400);
    }

    const saved = state.posts.filter((post) => post.image).length;
    const failed = state.posts.length - saved;
    state.phase = 'done';
    const savedLabel = `${saved} ${saved === 1 ? 'print salvo' : 'prints salvos'} em ${state.folder}.`;
    state.message = failed
      ? `Pronto. ${savedLabel} ${failed} ${failed === 1 ? 'post não abriu' : 'posts não abriram'}.${gap}`
      : `Pronto. ${savedLabel}${gap}`;
    touch();
    await writeManifest(outDir, { username, since, until, posts: state.posts });
  } catch (error) {
    await writeManifest(outDir, { username, since, until, posts: state.posts }).catch(() => {});
    throw friendlyBrowserError(error);
  } finally {
    if (context) await saveSession(context).catch(() => {});
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
  }
}

function feedGap(reachedStart, loggedIn, oldest) {
  if (reachedStart) return '';
  const when = formatDateKey(oldest);
  if (loggedIn) {
    return ` O feed carregado começa em ${when}. O Instagram não trouxe posts mais antigos nessa busca.`;
  }
  return ` O Instagram só liberou o feed a partir de ${when}.`;
}

function postCap(loggedIn) {
  const raw = Number(process.env.MAX_POSTS);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return loggedIn ? 400 : 60;
}

function shortcodeToMillis(shortcode) {
  let id = 0n;
  for (const char of shortcode) {
    const index = ALPHABET.indexOf(char);
    if (index < 0) return null;
    id = id * 64n + BigInt(index);
  }
  const ms = Number((id >> 23n) + IG_EPOCH);
  return Number.isFinite(ms) ? ms : null;
}

function millisToDateKey(ms) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

function isRealDate(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function publicPostUrl(post) {
  if (post.kind === 'reel') {
    return `https://www.instagram.com/reel/${post.shortcode}/?hl=pt-br`;
  }
  return `https://www.instagram.com/p/${post.shortcode}/?hl=pt-br&img_index=1`;
}

function embedUrl(post) {
  const kind = post.kind === 'reel' ? 'reel' : 'p';
  return `https://www.instagram.com/${kind}/${post.shortcode}/embed/captioned/`;
}

function approveWaitMs() {
  const raw = Number(process.env.IG_APPROVE_WAIT_MS);
  if (Number.isFinite(raw) && raw >= 10000) return raw;
  return 180000;
}

async function openInstagram(state, touch) {
  const plan = proxyAttemptPlan();
  let lastError;
  for (let attempt = 0; attempt < plan.length; attempt += 1) {
    if (attempt > 0) rotateProxySession();
    const country = plan[attempt];
    const proxy = buildProxy(true, country);
    let browser;
    let context;
    try {
      browser = await launchBrowser(proxy);
      context = await openContext(browser, proxy);
      await context.addInitScript(() => {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      });
      const page = await context.newPage();
      const loggedIn = await ensureLoggedIn(page, context, state, touch);
      return { browser, context, page, api: context.request, loggedIn };
    } catch (error) {
      await context?.close().catch(() => {});
      await browser?.close().catch(() => {});
      lastError = error;
      const canRotate = error.proxyBlocked && proxy && !proxy.custom && attempt < plan.length - 1;
      if (!canRotate) {
        if (error.proxyBlocked && proxy && !proxy.custom) {
          throw new Error('O Instagram limitou os IPs do proxy. Espere alguns minutos e tente de novo.');
        }
        throw error;
      }
      const next = plan[attempt + 1];
      console.log(next === country
        ? `Instagram limitou o IP (${country}). Tentando outro IP no mesmo país…`
        : `Instagram limitou o IP (${country}). Tentando ${next}…`);
      state.phase = 'opening';
      state.message = next === country
        ? 'O Instagram limitou esse IP. Tentando outro…'
        : `O Instagram limitou esse IP. Tentando ${next}…`;
      touch();
    }
  }
  throw lastError;
}

async function launchBrowser(proxy) {
  try {
    const options = {
      headless: process.env.HEADLESS !== '0',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--disable-dev-shm-usage',
      ],
    };
    if (proxy) {
      options.proxy = playwrightProxy(proxy);
      console.log(`Proxy residencial: ${proxy.server} (${proxy.label})`);
    }
    return await chromium.launch(options);
  } catch (error) {
    throw friendlyBrowserError(error);
  }
}

export function proxyStatus() {
  const proxy = buildProxy(false);
  if (!proxy) return { enabled: false };
  return { enabled: true, server: proxy.server, country: proxy.country, anonymous: !proxy.custom };
}

export function igAuthStatus() {
  const credentials = igCredentials();
  if (!credentials) return { enabled: false };
  return { enabled: true, username: credentials.username };
}

function igCredentials() {
  const username = String(process.env.IG_USERNAME || process.env.IG_USER || '').trim().replace(/^@/, '');
  const password = String(process.env.IG_PASSWORD || process.env.IG_PASS || '');
  if (!username || !password) return null;
  return { username, password };
}

function sessionStatePath() {
  if (!existsSync(SESSION_FILE)) return undefined;
  return SESSION_FILE;
}

function stableProxySessionId() {
  try {
    const saved = readFileSync(PROXY_SESSID_FILE, 'utf8').trim();
    if (/^[a-z0-9]{8,40}$/i.test(saved)) return saved;
  } catch {
    /* ainda não existe um IP residencial fixo para esta conta */
  }
  const id = randomSessionId();
  mkdirSync(SESSION_DIR, { recursive: true });
  writeFileSync(PROXY_SESSID_FILE, `${id}\n`);
  return id;
}

function browserTimezone(proxy) {
  if (proxy?.country === 'us') return 'America/New_York';
  if (proxy?.country === 'gb' || proxy?.country === 'uk') return 'Europe/London';
  return 'America/Sao_Paulo';
}

async function openContext(browser, proxy) {
  const options = {
    viewport: { width: 720, height: 1100 },
    deviceScaleFactor: 2,
    locale: 'pt-BR',
    timezoneId: browserTimezone(proxy),
    userAgent: UA,
    colorScheme: 'dark',
    ...(proxy ? { proxy: playwrightProxy(proxy) } : {}),
  };
  const saved = sessionStatePath();
  if (saved) options.storageState = saved;
  try {
    return await browser.newContext(options);
  } catch (error) {
    console.error('Sessão salva ignorada:', error.message);
    delete options.storageState;
    return browser.newContext(options);
  }
}

async function hasInstagramSession(context) {
  const cookies = await context.cookies('https://www.instagram.com');
  return cookies.some((cookie) => cookie.name === 'sessionid' && cookie.value);
}

async function saveSession(context) {
  if (!(await hasInstagramSession(context))) return;
  await mkdir(SESSION_DIR, { recursive: true });
  await context.storageState({ path: SESSION_FILE });
}

function isLoginPath(href) {
  try {
    return /\/accounts\/login\/?$/.test(new URL(href).pathname);
  } catch {
    return false;
  }
}

let pendingIgCode = '';
let submittedIgCode = '';

function instagramPath(href) {
  try {
    return new URL(href).pathname;
  } catch {
    return String(href || '');
  }
}

function isCheckpointUrl(href) {
  const pathName = instagramPath(href);
  if (/\/(challenge|two_factor|auth_platform|checkpoint|suspended|accounts\/disabled)(\/|$)/i.test(pathName)) return true;
  try {
    return /(?:^|[?&])(challenge|checkpoint)=/i.test(new URL(href).search);
  } catch {
    return false;
  }
}

export function submitIgCode(code) {
  const clean = String(code || '').replace(/\D/g, '');
  if (!/^\d{4,8}$/.test(clean)) {
    throw new Error('O código precisa ter de 4 a 8 dígitos.');
  }
  pendingIgCode = clean;
}

export function classifyLoginScreen({ href = '', text = '', codeField = false, passwordField = false, shownCode = '' } = {}) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  const pathName = instagramPath(href);
  if (/\/(suspended|accounts\/disabled)(\/|$)/i.test(pathName) || /conta (foi )?suspens|account (has been )?suspended|desativamos sua conta|we suspended/i.test(body)) {
    return packScreen('blocked', body);
  }
  if (codeField) return packScreen('code', body);
  if (/senha incorreta|password was incorrect|senha está incorreta|não pertence a uma conta|wasn't a match|não está correta/i.test(body)) {
    return packScreen('bad-password', body);
  }
  if (!isCheckpointUrl(href) && /comportamento automatizado|automated behavior|suspeita de automação|tente novamente mais tarde|try again later/i.test(body)) {
    return packScreen('automated', body);
  }
  if (/codeentry|two_factor/i.test(pathName)) return packScreen('code', body);
  if (/\/afad(\/|$)/i.test(pathName)) return packScreen('approve', body, shownCode);
  if (shownCode && /outro dispositivo|another device|no aplicativo|in the app|no outro/i.test(body)) {
    return packScreen('approve', body, shownCode);
  }
  if (/insira o c[oó]digo|digite o c[oó]digo|enter the code|c[oó]digo de (seguran[cç]a|confirma[cç][aã]o)|security code|6 d[ií]gitos|enviamos um c[oó]digo|we sent (you )?a code|authentication code|c[oó]digo do whatsapp|verifica[cç][aã]o em duas/i.test(body)) {
    return packScreen('code', body);
  }
  if (/aprove (o |este )?login|outro dispositivo|another device|confira (suas )?notifica|check your notifications|was this you|aguardando aprova|waiting for approval|abra o aplicativo|open the instagram app|we sent a notification|confirme que [eé] voc[eê]|confirm it'?s you/i.test(body)) {
    return packScreen('approve', body, shownCode);
  }
  if (passwordField && isLoginPath(href)) return packScreen('login', body);
  if (isCheckpointUrl(href)) return packScreen('review', body);
  return packScreen('ok', body);
}

function packScreen(kind, text, shownCode = '') {
  return { kind, text, shownCode: shownCode || '' };
}

function isChallengeKind(kind) {
  return kind === 'code' || kind === 'approve' || kind === 'review';
}

function throwIfHard(screen) {
  if (screen.kind === 'bad-password') {
    throw new Error('O Instagram recusou o login. Confira IG_USERNAME e IG_PASSWORD no .env.');
  }
  if (screen.kind === 'automated') {
    throw new Error('O Instagram bloqueou o login por suspeita de automação. Espere alguns minutos e tente de novo.');
  }
  if (screen.kind === 'blocked') {
    throw new Error('O Instagram bloqueou esta conta ou pediu uma revisão manual.');
  }
}

function codeWasRejected(text) {
  return /c[oó]digo.{0,40}(inv[aá]lido|incorreto|errado|n[aã]o corresponde|expirad)|incorrect.{0,20}code|wrong code|that code (is|'s) (incorrect|wrong)|n[aã]o reconhecemos esse c[oó]digo|check the code and try again/i.test(text);
}

function describeChallenge(screen) {
  if (screen.kind === 'code') {
    return {
      challenge: 'code',
      message: 'O Instagram pediu um código. Digite ele aqui que eu coloco na tela de login.',
    };
  }
  if (screen.kind === 'approve') {
    const code = screen.shownCode ? ` Se o aplicativo pedir, use o código ${screen.shownCode}.` : '';
    return {
      challenge: 'approve',
      message: `O Instagram pediu para confirmar no aplicativo. Abra o Instagram no celular e aceite o aviso de login.${code} O aviso de “dispositivo fez login” não é essa confirmação. Esta janela fecha quando a entrada terminar.`,
    };
  }
  const excerpt = screen.text.replace(/\s+/g, ' ').replace(/["“”]/g, '').trim().slice(0, 140);
  const quoted = excerpt ? ` A tela diz: “${excerpt}”.` : '';
  return {
    challenge: 'review',
    message: `O Instagram segurou o login.${quoted} Se pediu um código, digite aqui. Se pediu só para confirmar, aceite no aplicativo.`,
  };
}

function publishChallenge(state, screen, note, touch) {
  const described = describeChallenge(screen);
  const nextNote = note || '';
  if (state.challenge === described.challenge && state.message === described.message && state.challengeNote === nextNote) return;
  state.challenge = described.challenge;
  state.message = described.message;
  state.challengeNote = nextNote;
  touch();
}

async function readLoginScreen(page) {
  const href = page.url();
  const info = await page.evaluate(() => {
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
    const inputs = [...document.querySelectorAll('input')].filter(visible);
    const digitBoxes = inputs.filter((input) => input.maxLength === 1).length >= 4;
    const codeField = digitBoxes || inputs.some((input) => {
      if ((input.type || '').toLowerCase() === 'password' || input.maxLength === 1) return false;
      const blob = `${input.name} ${input.id} ${input.autocomplete} ${input.inputMode} ${input.getAttribute('aria-label') || ''} ${input.placeholder || ''}`.toLowerCase();
      if (/verification|security_code|one-time-code/.test(blob)) return true;
      return input.inputMode === 'numeric' && /c[oó]digo|code|d[ií]gito/.test(text);
    });
    const passwordField = inputs.some((input) => (input.type || '').toLowerCase() === 'password');
    let shownCode = '';
    if (!codeField) {
      for (const el of document.querySelectorAll('span, div, strong, h1, h2, p')) {
        if (el.children.length) continue;
        const value = (el.innerText || '').trim();
        if (/^\d{3}\s\d{3}$/.test(value) || /^\d{6,8}$/.test(value)) {
          shownCode = value.replace(/\s/g, '');
          break;
        }
      }
    }
    return { text, codeField, passwordField, shownCode };
  }).catch(() => ({ text: '', codeField: false, passwordField: false, shownCode: '' }));
  return classifyLoginScreen({ href, ...info });
}

async function sessionReady(page, context) {
  if (!(await hasInstagramSession(context))) return false;
  return !isLoginPath(page.url()) && !isCheckpointUrl(page.url());
}

async function ensureLoggedIn(page, context, state, touch) {
  const credentials = igCredentials();
  if (!credentials) return false;

  pendingIgCode = '';
  submittedIgCode = '';
  state.challenge = null;
  state.challengeNote = '';
  state.phase = 'opening';
  state.message = 'Entrando no Instagram…';
  touch();

  if (await hasInstagramSession(context)) {
    await gotoInstagram(page, 'https://www.instagram.com/');
    await page.waitForTimeout(800);
    await dismissPopups(page);
    if (await sessionReady(page, context)) {
      console.log(`Sessão do Instagram reutilizada (@${credentials.username}).`);
      await saveSession(context);
      return true;
    }
    const screen = await readLoginScreen(page);
    throwIfHard(screen);
    if (isChallengeKind(screen.kind)) {
      console.log('A sessão salva caiu numa confirmação do Instagram.');
      await waitForCheckpoint(page, context, state, touch);
      await finishLogin(page, context, state, touch, credentials);
      return true;
    }
  }

  console.log(`Entrando no Instagram como @${credentials.username}…`);
  await gotoInstagram(page, 'https://www.instagram.com/accounts/login/');
  await page.waitForTimeout(800);
  await dismissPopups(page);

  const userField = page.locator('input[name="username"], input[name="email"]').first();
  try {
    await userField.waitFor({ state: 'visible', timeout: 25000 });
  } catch {
    throw proxyBlockedError('A tela de login do Instagram não abriu. O IP do proxy foi limitado.');
  }
  await userField.fill(credentials.username);
  const passField = page.locator('input[name="pass"]:visible, input[name="password"]:visible, input[type="password"]:visible').first();
  if (!(await passField.isVisible().catch(() => false))) {
    const next = page.getByRole('button', { name: /continuar|próximo|avançar|next/i }).first();
    if (await next.isVisible().catch(() => false)) await next.click().catch(() => {});
  }
  try {
    await passField.waitFor({ state: 'visible', timeout: 10000 });
  } catch {
    throw proxyBlockedError('A tela de senha do Instagram não abriu. O IP do proxy foi limitado.');
  }
  await passField.fill(credentials.password);
  const submit = page.locator('button[type="submit"]').first();
  if (await submit.isVisible().catch(() => false)) await submit.click();
  else await page.getByRole('button', { name: /entrar|log in/i }).first().click();

  const leftLogin = await page.waitForURL((url) => !isLoginPath(url.href), { timeout: 35000 })
    .then(() => true)
    .catch(() => false);
  const screen = await readLoginScreen(page);
  throwIfHard(screen);
  if (!(await sessionReady(page, context)) && (isChallengeKind(screen.kind) || !leftLogin || isCheckpointUrl(page.url()))) {
    await waitForCheckpoint(page, context, state, touch);
  }

  await finishLogin(page, context, state, touch, credentials);
  return true;
}

async function finishLogin(page, context, state, touch, credentials) {
  await dismissPopups(page);
  if (!(await sessionReady(page, context))) {
    await page.waitForTimeout(1500);
    await dismissPopups(page);
  }
  if (!(await sessionReady(page, context))) {
    throw new Error('Não consegui entrar no Instagram com a conta do .env.');
  }
  state.challenge = null;
  state.challengeNote = '';
  state.message = 'Login confirmado. Seguindo…';
  touch();
  await saveSession(context);
  console.log(`Login no Instagram ok (@${credentials.username}).`);
}

async function waitForCheckpoint(page, context, state, touch) {
  let deadline = Date.now() + (state.approveWaitMs || approveWaitMs());
  const loginDeadline = Date.now() + 45000;
  let lastNote = 0;
  let announced = '';
  let probed = false;
  let awaitingCode = false;
  let codeNote = '';
  let sawChallenge = false;
  let lastScreen = { kind: 'login', text: '', shownCode: '' };

  while (Date.now() < deadline) {
    await dismissPopups(page, { cookiesOnly: true });
    if (await sessionReady(page, context)) return;

    let screen = await readLoginScreen(page);
    throwIfHard(screen);
    lastScreen = screen;

    if (!probed && screen.kind !== 'code' && await hasInstagramSession(context) && (isCheckpointUrl(page.url()) || isLoginPath(page.url()))) {
      probed = true;
      await gotoInstagram(page, 'https://www.instagram.com/');
      await page.waitForTimeout(700);
      await dismissPopups(page, { cookiesOnly: true });
      if (await sessionReady(page, context)) return;
      screen = await readLoginScreen(page);
      throwIfHard(screen);
      lastScreen = screen;
    }

    if (isChallengeKind(screen.kind)) {
      sawChallenge = true;
      if (announced !== screen.kind) {
        announced = screen.kind;
        console.log(`Confirmação do Instagram (${screen.kind}): ${page.url()}`);
        const snippet = screen.text.replace(/\s+/g, ' ').trim().slice(0, 180);
        if (snippet) console.log(snippet);
        await saveCheckpointShot(page);
      }
      if (submittedIgCode && codeWasRejected(screen.text)) {
        submittedIgCode = '';
        pendingIgCode = '';
        awaitingCode = false;
        codeNote = 'Esse código não passou. Digite outro.';
      }
      if (readPendingCode()) codeNote = '';
      if (codeNote) {
        publishChallenge(state, screen, codeNote, touch);
      } else if (awaitingCode && (screen.kind === 'code' || screen.kind === 'review')) {
        if (state.challenge !== screen.kind || state.message !== 'Colocando o código no Instagram…' || state.challengeNote) {
          state.challenge = screen.kind;
          state.challengeNote = '';
          state.message = 'Colocando o código no Instagram…';
          touch();
        }
      } else {
        awaitingCode = false;
        publishChallenge(state, screen, '', touch);
      }
      if (screen.kind !== 'approve') {
        const typed = await applyCheckpointCode(page, screen.kind);
        if (typed) {
          awaitingCode = true;
          state.challenge = screen.kind;
          state.challengeNote = '';
          state.message = 'Colocando o código no Instagram…';
          touch();
          if (deadline - Date.now() < 60000) deadline += 90000;
          await page.waitForTimeout(1200);
          continue;
        }
      }
    } else if (state.challenge) {
      state.challenge = null;
      state.challengeNote = '';
      state.message = 'Ainda entrando no Instagram…';
      touch();
      awaitingCode = false;
    } else if (!sawChallenge && state.message === 'Entrando no Instagram…' && Date.now() + 45000 - loginDeadline > 8000) {
      state.message = 'Ainda entrando no Instagram…';
      touch();
    }

    if (!sawChallenge && screen.kind === 'login' && Date.now() > loginDeadline) break;

    if (Date.now() - lastNote > 15000) {
      const left = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      console.log(`Ainda no Instagram (${screen.kind}). Faltam ${left}s.`);
      lastNote = Date.now();
    }
    await page.waitForTimeout(1000);
  }

  await saveCheckpointShot(page);
  throw checkpointFailure(lastScreen);
}

function checkpointFailure(screen) {
  if (screen.kind === 'approve') {
    return new Error('O Instagram pediu para confirmar no aplicativo e a confirmação não chegou a tempo.');
  }
  if (screen.kind === 'code' || screen.kind === 'review') {
    return new Error('O Instagram pediu um código e o login não foi confirmado a tempo.');
  }
  if (screen.kind === 'login') {
    return new Error('Não consegui entrar no Instagram com a conta do .env. A tela de login não avançou.');
  }
  return new Error('Não consegui entrar no Instagram com a conta do .env.');
}

function readPendingCode() {
  if (pendingIgCode) return pendingIgCode;
  const file = path.join(SESSION_DIR, 'code.txt');
  if (!existsSync(file)) return '';
  const code = readFileSync(file, 'utf8').trim();
  return /^\d{4,8}$/.test(code) ? code : '';
}

function clearPendingCode() {
  pendingIgCode = '';
  const file = path.join(SESSION_DIR, 'code.txt');
  if (existsSync(file)) writeFileSync(file, '');
}

async function applyCheckpointCode(page, kind) {
  const code = readPendingCode();
  if (!code || code === submittedIgCode) return false;
  const typed = await typeVerificationCode(page, code, kind);
  if (!typed) return false;
  submittedIgCode = code;
  clearPendingCode();
  console.log('Código enviado ao Instagram.');
  return true;
}

async function typeVerificationCode(page, code, kind) {
  const boxes = page.locator('input[maxlength="1"]:visible');
  if (await boxes.count() >= 4) {
    await boxes.first().click();
    await page.keyboard.type(code, { delay: 40 });
    await clickVerificationSubmit(page);
    return true;
  }
  const selectors = [
    'input[name="verificationCode"]:visible',
    'input[name="security_code"]:visible',
    'input[autocomplete="one-time-code"]:visible',
  ];
  if (kind === 'code') selectors.push('input[inputmode="numeric"]:visible');
  const field = page.locator(selectors.join(', ')).first();
  if (!(await field.isVisible().catch(() => false))) return false;
  await field.fill('');
  await field.fill(code);
  await clickVerificationSubmit(page);
  return true;
}

async function clickVerificationSubmit(page) {
  const button = page.getByRole('button', { name: /confirmar|confirm|verificar|verify|enviar|submit|avançar|^next$/i }).first();
  if (await button.isVisible().catch(() => false)) {
    await button.click().catch(() => {});
    return;
  }
  const submit = page.locator('button[type="submit"]:visible').first();
  if (await submit.isVisible().catch(() => false)) await submit.click().catch(() => {});
}

async function saveCheckpointShot(page) {
  await mkdir(SESSION_DIR, { recursive: true }).catch(() => {});
  await page.screenshot({ path: path.join(SESSION_DIR, 'checkpoint.png') }).catch(() => {});
}

function buildProxy(withSession = true, country = proxyCountry()) {
  const login = String(process.env.PROXY_USERNAME || process.env.PROXY_USER || '').trim();
  const password = String(process.env.PROXY_PASSWORD || process.env.PROXY_PASS || '');
  if (!login || !password) return null;

  const resolved = country || proxyCountry();
  const custom = login.includes('__');
  const sessionPart = withSession
    ? `;sessid.${igCredentials() ? stableProxySessionId() : randomSessionId()}`
    : '';
  const username = custom
    ? login
    : `${login}__cr.${resolved};anon.1${sessionPart}`;

  return {
    server: normalizeProxyServer(process.env.PROXY_SERVER),
    username,
    password,
    country: resolved,
    custom,
    label: custom
      ? `residencial DataImpulse, país ${resolved}`
      : `residencial DataImpulse, país ${resolved}, anônimo`,
  };
}

function proxyCountry() {
  const country = String(process.env.PROXY_COUNTRY || 'us').trim().toLowerCase();
  return /^[a-z]{2}$/.test(country) ? country : 'us';
}

function proxyAttemptPlan() {
  const country = proxyCountry();
  const login = String(process.env.PROXY_USERNAME || process.env.PROXY_USER || '').trim();
  const password = String(process.env.PROXY_PASSWORD || process.env.PROXY_PASS || '');
  if (!login || !password || login.includes('__')) return [country];
  const fallbacks = String(process.env.PROXY_COUNTRIES || 'br,de,gb')
    .split(/[,;\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => /^[a-z]{2}$/.test(item) && item !== country);
  return [country, country, ...fallbacks.slice(0, 2)];
}

function rotateProxySession() {
  const id = randomSessionId();
  mkdirSync(SESSION_DIR, { recursive: true });
  writeFileSync(PROXY_SESSID_FILE, `${id}\n`);
  return id;
}

async function gotoInstagram(page, url) {
  let response;
  try {
    response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  } catch (error) {
    throw proxyBlockedError(error.message);
  }
  const status = response?.status() || 0;
  if (status === 429 || status === 403) {
    throw proxyBlockedError(`O Instagram limitou este IP (HTTP ${status}).`);
  }
  return response;
}

function proxyBlockedError(message) {
  const error = new Error(message);
  error.proxyBlocked = true;
  return error;
}

function playwrightProxy(proxy) {
  return {
    server: proxy.server,
    username: proxy.username,
    password: proxy.password,
    bypass: 'localhost,127.0.0.1',
  };
}

function normalizeProxyServer(raw) {
  const value = String(raw || 'http://gw.dataimpulse.com:823').trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  return `http://${value}`;
}

function randomSessionId() {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function loadDotEnv(root) {
  let text;
  try {
    text = readFileSync(path.join(root, '.env'), 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    const key = match[1];
    if (process.env[key] != null && process.env[key] !== '') continue;
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"'))
      || (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function friendlyBrowserError(error) {
  const message = String(error?.message || error || '');
  if (/esperar alguns minutos|parada de mostrar|conta é privada|não está disponível|Não consegui ver os posts|Instagram recusou|confirmação extra|tela de login|suspeita de automação|conta do \.env|limitou/i.test(message)) {
    return error;
  }
  if (/Executable doesn't exist|browserType.launch|playwright install/i.test(message)) {
    return new Error('O Chromium do Playwright não está instalado. No servidor: npx playwright install chromium');
  }
  if (/ERR_PROXY|ERR_TUNNEL|407|proxy authentication|Proxy responded/i.test(message)) {
    return new Error('Não consegui autenticar no proxy residencial. Confira PROXY_USERNAME e PROXY_PASSWORD no .env.');
  }
  return error;
}

async function collectPosts(page, profileUrl, since, until, state, touch, loggedIn) {
  const known = new Map();
  page.on('response', async (response) => {
    const url = response.url();
    if (!/instagram\.com/.test(url)) return;
    const type = response.headers()['content-type'] || '';
    if (!/json|javascript/i.test(type) && !/web_profile_info|graphql|query/i.test(url)) return;
    try {
      const data = await response.json();
      absorbJson(data, known);
    } catch {
      /* resposta não é JSON */
    }
  });

  await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(1500);
  await dismissPopups(page);

  const snapshot = await readProfile(page);
  if (snapshot.unavailable) throw new Error('Esse perfil não está disponível.');
  if (snapshot.privateAccount) {
    throw new Error(loggedIn
      ? 'Essa conta é privada e a conta do servidor não segue esse perfil.'
      : 'Essa conta é privada. Sem login o script só lê perfil aberto.');
  }

  absorbList(snapshot.posts, known);
  absorbList(await linksOnPage(page), known);
  let reachedStart = frontierReached(known, since);
  const maxScrolls = loggedIn ? 180 : 40;
  const idleLimit = loggedIn ? 4 : 3;
  let idle = 0;
  for (let scrolls = 0; !reachedStart && scrolls < maxScrolls && idle < idleLimit; scrolls += 1) {
    const matched = matchedPosts(known, since, until);
    state.message = `Lendo o perfil… ${matched.length} ${matched.length === 1 ? 'post' : 'posts'} entre ${formatDateKey(since)} e ${formatDateKey(until)}.`;
    touch();
    const seen = new Set(known.keys());
    const grew = await scrollForMore(page, known);
    const added = [...known.values()].filter((post) => !seen.has(post.shortcode));
    const frontier = oldestDateOf(added);
    if (frontier && frontier <= since) {
      reachedStart = true;
      break;
    }
    if (grew || added.length > 0) idle = 0;
    else idle += 1;
  }

  const cap = postCap(loggedIn);
  const matched = matchedPosts(known, since, until);
  if (matched.length > cap) {
    state.message = `Achei ${matched.length} posts. Vou tirar print dos ${cap} mais antigos entre ${formatDateKey(since)} e ${formatDateKey(until)}.`;
    touch();
  }
  return {
    posts: matched.slice(0, cap),
    reachedStart,
  };
}

function absorbJson(data, known) {
  const found = [];
  walkJson(data, (node) => {
    const shortcode = node.shortcode || node.code;
    if (typeof shortcode !== 'string' || !/^[A-Za-z0-9_-]{5,}$/.test(shortcode)) return;
    const video = node.is_video || node.media_type === 2 || node.product_type === 'clips' || node.__typename === 'GraphVideo';
    found.push({ shortcode, kind: video ? 'reel' : 'p' });
  });
  absorbList(found, known);
}

function walkJson(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (!Array.isArray(node)) visit(node);
  for (const value of Object.values(node)) {
    if (value && typeof value === 'object') walkJson(value, visit);
  }
}

function absorbList(batch, known) {
  for (const post of batch) {
    if (!post?.shortcode || known.has(post.shortcode)) continue;
    const ms = shortcodeToMillis(post.shortcode);
    if (ms == null) continue;
    known.set(post.shortcode, { ...post, ms, date: millisToDateKey(ms) });
  }
}

function oldestDateOf(posts) {
  let oldest = null;
  for (const post of posts) {
    if (!oldest || post.date < oldest) oldest = post.date;
  }
  return oldest;
}

function frontierReached(known, since) {
  const newest = [...known.values()].sort((a, b) => b.ms - a.ms).slice(0, 12);
  const oldest = oldestDateOf(newest);
  return Boolean(oldest && oldest <= since);
}

function matchedPosts(known, since, until) {
  return [...known.values()]
    .filter((post) => post.date >= since && post.date <= until)
    .sort((a, b) => a.ms - b.ms || a.shortcode.localeCompare(b.shortcode));
}

async function linksOnPage(page) {
  return page.evaluate(() => {
    const root = document.querySelector('main') || document.body;
    const found = new Map();
    for (const link of root.querySelectorAll('a[href]')) {
      const match = (link.getAttribute('href') || '').match(/\/(p|reel)\/([A-Za-z0-9_-]+)/);
      if (!match || found.has(match[2])) continue;
      found.set(match[2], match[1]);
    }
    return [...found].map(([shortcode, kind]) => ({ shortcode, kind }));
  });
}

async function scrollForMore(page, known) {
  const before = known.size;
  await page.mouse.wheel(0, 3200).catch(() => {});
  await page.evaluate(() => {
    window.scrollTo(0, document.body.scrollHeight);
    let best = null;
    let bestRoom = 0;
    for (const node of document.querySelectorAll('main, div')) {
      const room = node.scrollHeight - node.clientHeight;
      if (room > bestRoom) {
        best = node;
        bestRoom = room;
      }
    }
    if (best) best.scrollTop = best.scrollHeight;
  }).catch(() => {});
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await page.waitForTimeout(400);
    absorbList(await linksOnPage(page), known);
    if (known.size > before) return true;
  }
  return known.size > before;
}

async function readProfile(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').slice(0, 5000);
    const posts = [];
    const seen = new Set();
    const root = document.querySelector('main') || document.body;
    for (const link of root.querySelectorAll('a[href]')) {
      const match = (link.getAttribute('href') || '').match(/\/(p|reel)\/([A-Za-z0-9_-]+)/);
      if (!match || seen.has(match[2])) continue;
      seen.add(match[2]);
      posts.push({ kind: match[1], shortcode: match[2] });
    }
    return {
      posts,
      privateAccount: /essa conta é privada|this account is private/i.test(text),
      unavailable: /página não está disponível|page isn't available|sorry, this page/i.test(text),
    };
  });
}

async function dismissPopups(page, options = {}) {
  const labels = [
    /permitir todos os cookies/i,
    /aceitar todos/i,
    /allow all cookies/i,
    /somente permitir o essencial/i,
    /decline optional cookies/i,
  ];
  if (!options.cookiesOnly) {
    labels.unshift(/agora não/i, /not now/i);
  }
  for (let round = 0; round < 3; round += 1) {
    let clicked = false;
    for (const name of labels) {
      const button = page.getByRole('button', { name }).first();
      if (await button.isVisible().catch(() => false)) {
        await button.click({ timeout: 1000 }).catch(() => {});
        clicked = true;
        await page.waitForTimeout(300);
      }
    }
    if (!clicked) break;
  }
}

async function shootPost(page, post, username, file, api) {
  const html = await fetchEmbedHtml(post, api);
  if (html && /EmbeddedMedia|EmbedFrame|Embed /.test(html)) {
    const extra = extraShortcodes(html, post.shortcode);
    if (extra.length) console.log('mais urls no embed', post.shortcode, extra.join(','));
    try {
      await setPageHtml(page, isolateEmbedHtml(html));
      await waitForEmbedMedia(page);
      if (await screenshotEmbed(page, file)) return true;
    } catch (error) {
      console.error('embed html', post.shortcode, error.message);
    }
  }

  try {
    await page.goto(embedUrl(post), { waitUntil: 'domcontentloaded', timeout: 30000 });
    await waitForEmbedMedia(page);
    if (await screenshotEmbed(page, file)) return true;
  } catch (error) {
    console.error('embed goto', post.shortcode, error.message);
  }

  const parsed = html ? parseEmbed(html, username) : null;
  if (parsed?.image) {
    const image = await fetchBinary(parsed.image, api);
    if (image) {
      await setPageHtml(page, cardHtml({
        username: parsed.username || username,
        caption: parsed.caption,
        dateLabel: formatDateKey(post.date),
        imageUri: dataUri(image),
      }));
      await page.waitForTimeout(200);
      const card = page.locator('article').first();
      if (await card.count()) {
        await card.screenshot({ path: file, animations: 'disabled' });
        return true;
      }
    }
  }
  return false;
}

async function setPageHtml(page, html) {
  await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 15000 });
}

async function waitForEmbedMedia(page) {
  await page.waitForFunction(() => (
    [...document.querySelectorAll('img')].some((img) => img.naturalWidth > 200)
    || document.querySelector('.Embed, .Content.EmbedFrame, .EmbeddedMedia')
  ), { timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(400);
}

async function screenshotEmbed(page, file) {
  const target = page.locator('.Embed, .Content.EmbedFrame, .EmbeddedMedia').first();
  if (await target.count()) {
    const box = await target.boundingBox().catch(() => null);
    if (box && box.width > 200 && box.height > 200) {
      await target.screenshot({ path: file, animations: 'disabled' });
      return true;
    }
  }
  const ready = await page.evaluate(() => (
    [...document.querySelectorAll('img')].some((img) => img.naturalWidth > 200)
  )).catch(() => false);
  if (!ready) return false;
  await page.screenshot({ path: file, animations: 'disabled', fullPage: true });
  return true;
}

async function fetchEmbedHtml(post, api) {
  const urls = [embedUrl(post)];
  if (post.kind === 'reel') urls.push(`https://www.instagram.com/p/${post.shortcode}/embed/captioned/`);
  else urls.push(`https://www.instagram.com/reel/${post.shortcode}/embed/captioned/`);

  for (const url of urls) {
    try {
      const response = await api.get(url, {
        headers: {
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'pt-BR,pt;q=0.9',
          'Sec-Fetch-Dest': 'iframe',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Site': 'cross-site',
          Referer: 'https://about.instagram.com/',
        },
        timeout: 30000,
        maxRedirects: 5,
      });
      if (!response.ok()) continue;
      const html = await response.text();
      if (/EmbeddedMedia|EmbedFrame/.test(html)) return html;
    } catch (error) {
      console.error('fetch embed', url, error.message);
    }
  }
  return '';
}

function extraShortcodes(html, current) {
  return [...new Set((html.match(/\/(?:p|reel)\/([A-Za-z0-9_-]+)/g) || [])
    .map((part) => part.split('/')[2])
    .filter((code) => code && code !== current))];
}

function isolateEmbedHtml(html) {
  const stripped = html
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '');
  if (/<base /i.test(stripped)) return stripped;
  return stripped.replace('<head>', '<head><base href="https://www.instagram.com/">');
}

function parseEmbed(html, username) {
  const image = html.match(/class="EmbeddedMediaImage"[^>]*src="([^"]+)"/)
    || html.match(/<img[^>]*class="EmbeddedMediaImage"[^>]*src="([^"]+)"/);
  const captionMatch = html.match(/class="Caption"[^>]*>([\s\S]*?)<\/div>/);
  const caption = captionMatch
    ? captionMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 400)
    : '';
  const user = html.match(/instagram\.com\/([A-Za-z0-9._]+)\//);
  return {
    image: image ? decodeHtml(image[1]) : '',
    caption,
    username: user && !RESERVED.has(user[1]) ? user[1] : username,
  };
}

function decodeHtml(value) {
  return value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#064;/g, '@');
}

async function fetchBinary(url, api) {
  try {
    const response = await api.get(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: 'https://www.instagram.com/',
      },
      timeout: 30000,
    });
    if (!response.ok()) return null;
    const bytes = Buffer.from(await response.body());
    const type = response.headers()['content-type'] || 'image/jpeg';
    return { bytes, type };
  } catch {
    return null;
  }
}

function dataUri({ bytes, type }) {
  return `data:${type};base64,${bytes.toString('base64')}`;
}

function cardHtml({ username, caption, dateLabel, imageUri }) {
  const safeCaption = escapeHtml(caption || '');
  const safeUser = escapeHtml(username || '');
  const safeDate = escapeHtml(dateLabel || '');
  return `<!doctype html>
<html><head><meta charset="utf-8">
<style>
  html, body { margin: 0; background: #111; }
  article {
    width: 540px;
    margin: 0 auto;
    background: #000;
    color: #f5f5f5;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  header, footer { padding: 14px 16px; font-size: 14px; font-weight: 600; }
  img { display: block; width: 100%; }
  p { margin: 0; padding: 0 16px 16px; font-size: 14px; line-height: 1.4; font-weight: 400; }
  footer { color: #bdbdbd; font-weight: 500; font-size: 12px; }
</style></head>
<body>
<article>
  <header>@${safeUser}</header>
  <img src="${imageUri}" alt="">
  ${safeCaption ? `<p>${safeCaption}</p>` : ''}
  <footer>${safeDate}</footer>
</article>
</body></html>`;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function writeManifest(outDir, { username, since, until, posts }) {
  const payload = {
    profile: `https://www.instagram.com/${username}/`,
    since,
    until,
    posts: posts.map((post) => ({
      date: post.date,
      url: post.url,
      file: post.image ? path.basename(post.image.split('?')[0]) : null,
      error: post.error,
    })),
  };
  await writeFile(path.join(outDir, 'manifest.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  const links = posts.filter((post) => post.url).map((post) => post.url);
  await writeFile(path.join(outDir, 'links.txt'), links.length ? `${links.join('\n')}\n` : '', 'utf8');
}
