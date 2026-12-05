/**
 * sniff.mjs — 页面嗅探：当 yt-dlp 认不出一个网页时，找出页面里真正的视频地址。
 *
 * 两层，先便宜后通用：
 *   1. 静态嗅探：抓页面 HTML 和脚本，用正则找写死在里面的媒体直链（mp4 / m3u8 / mpd…）。
 *      一两秒，不开浏览器。很多"自制课程页 / 企业官网 / 活动页"都是这种。
 *   2. 浏览器嗅探：静态找不到时，用无头 Edge/Chrome（CDP；Node 22 自带 WebSocket，零依赖）
 *      真的把页面打开、点播放，监听网络请求，拿到播放器实际请求的媒体地址和请求头
 *      （Referer / UA / Cookie）。需要签名或由 JS 拼出来的地址只有这一层能拿到。
 *
 * 边界：用的是全新的临时浏览器配置，不带你任何登录态 —— 只处理"公开网站"能匿名播放的视频；
 * 不绕过 DRM（发现 license 请求会如实上报），不读取你真实浏览器里的 cookies。
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export const SNIFF_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MEDIA_EXT = new Set(['m3u8', 'mpd', 'mp4', 'm4v', 'webm', 'mov', 'flv', 'mkv']);

/** 与 url.js 同一份内网名单：嗅探只对公网 http(s) 地址发请求 */
const PRIVATE_HOST = [
  /^localhost$/i,
  /^127\./,
  /^0\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^\[?::1\]?$/,
  /^\[?f[cd][0-9a-f]{2}:/i,
];

/** DRM 许可证请求的特征：看到了就如实上报，不去碰 */
const LICENSE_RE = /widevine|fairplay|playready|clearkey|cenc|getlicense|\/license\/|drm\/license/i;

export function isPublicHttpUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    return !PRIVATE_HOST.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

function assertPublic(raw) {
  if (!isPublicHttpUrl(raw)) throw new Error(`only public http(s) links are fetched: ${raw}`);
  return raw;
}

export function kindOf(url, mime = '') {
  if (/mpegurl/i.test(mime) || /\.m3u8(\?|$)/i.test(url)) return 'hls';
  if (/dash\+xml/i.test(mime) || /\.mpd(\?|$)/i.test(url)) return 'dash';
  return 'file';
}

function looksLikeMedia(url, mime = '') {
  if (/mpegurl|dash\+xml/i.test(mime)) return true;
  if (/^(video|audio)\//i.test(mime)) return true;
  return MEDIA_EXT.has(url.split(/[?#]/)[0].split('.').pop().toLowerCase());
}

/** HLS/DASH 的单个分片不是候选：它所属的清单（m3u8 / mpd）才是 */
function isSegment(url, mime = '') {
  if (/mp2t|iso\.segment/i.test(mime)) return true;
  return /\.(ts|m4s)(\?|$)/i.test(url.split('#')[0]);
}

const decodeEntities = (s) => String(s)
  .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"').replace(/&#39;/g, "'").replace(/&nbsp;/gi, ' ');

function pageHeaders(referer) {
  return {
    'User-Agent': SNIFF_UA,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(referer ? { Referer: referer } : {}),
  };
}

async function readTextLimited(res, maxBytes) {
  const len = Number(res.headers.get('content-length')) || 0;
  if (len > maxBytes) return null;
  const reader = res.body?.getReader?.();
  if (!reader) return '';
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.byteLength;
    chunks.push(value);
    if (got > maxBytes) break;
  }
  const merged = new Uint8Array(got);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder('utf-8').decode(merged);
}

async function fetchText(url, referer, maxBytes, timeoutMs) {
  try {
    const res = await fetch(url, { headers: pageHeaders(referer), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return await readTextLimited(res, maxBytes);
  } catch {
    return null;
  }
}

async function mapLimit(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  }));
}

/** 把文本里"长得像媒体地址"的链接收进 found（Map）。base 用来还原相对路径。 */
function addUrl(found, raw, base, source) {
  const cleaned = String(raw ?? '').trim().replace(/[.,;:!?)\]}'"`]+$/, '');
  if (!cleaned) return;
  let u;
  try { u = new URL(cleaned, base); } catch { return; }
  if (!isPublicHttpUrl(u.href)) return;
  const path = u.pathname;
  const ext = path.split('.').pop().toLowerCase();
  if (!MEDIA_EXT.has(ext)) return;
  // 排除明显不是视频的：脚本 / 图片 / 样式
  if (/\.(jpg|jpeg|png|gif|webp|css|js|html?|svg)$/i.test(path)) return;
  if (!found.has(u.href)) {
    found.set(u.href, { url: u.href, kind: kindOf(u.href), mimeType: '', headers: {}, source });
  }
}

function collectFromText(text, base, found, source) {
  const src = String(text).replace(/\\\//g, '/');   // JSON 字符串里被转义的斜杠
  for (const m of src.matchAll(/https?:\/\/[^\s"'`<>\\)]+/g)) addUrl(found, m[0], base, source);
  for (const m of src.matchAll(/["'`(](\/{1,2}[\w\-./~%+=@!:,]{3,})/g)) addUrl(found, m[1], base, source);
}

/* ------------------------------------------------------------------ 静态嗅探 */

/**
 * @returns {Promise<{ok:true, via:'static', pageTitle:string|null, candidates:Array, drm:false}
 *   | {ok:false, reason:'page-unreachable'|'not-a-page'|'no-media', detail?:string, pageTitle?:string}>}
 */
export async function staticSniff(url, { timeoutMs = 8000 } = {}) {
  const page = assertPublic(url);
  let res;
  try {
    res = await fetch(page, { headers: pageHeaders(), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { ok: false, reason: 'page-unreachable', detail: error.message };
  }
  const finalUrl = res.url || page;
  const ctype = (res.headers.get('content-type') || '').toLowerCase();

  // 链接本身就是媒体文件（yt-dlp 没认出来，但内容类型说明了一切）
  if (looksLikeMedia(finalUrl, ctype)) {
    return {
      ok: true, via: 'static', pageTitle: null, drm: false,
      candidates: [{ url: finalUrl, kind: kindOf(finalUrl, ctype), mimeType: ctype, headers: {}, source: 'direct' }],
    };
  }
  if (!/html|xml|json|text\/plain/.test(ctype)) {
    return { ok: false, reason: 'not-a-page', detail: `content-type = ${ctype || 'unknown'}` };
  }

  const html = await readTextLimited(res, 4 << 20);
  const pageTitle = decodeEntities((/<title[^>]*>([^<]*)<\/title>/i.exec(html ?? '')?.[1] ?? '').trim()) || null;
  const found = new Map();
  collectFromText(html, finalUrl, found, 'inline');
  for (const m of (html ?? '').matchAll(/<(?:video|source)\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
    addUrl(found, decodeEntities(m[1]), finalUrl, 'video-src');
  }

  // 页面脚本：同源的优先（业务代码里更可能写着媒体地址），跨源的（公共库）排后面
  const scripts = [...(html ?? '').matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)]
    .map((m) => decodeEntities(m[1]))
    .map((s) => { try { return new URL(s, finalUrl).href; } catch { return null; } })
    .filter(Boolean);
  let origin = '';
  try { origin = new URL(finalUrl).origin; } catch { /* 无 origin 就不排序 */ }
  const ordered = [...scripts.filter((s) => s.startsWith(origin)), ...scripts.filter((s) => !s.startsWith(origin))].slice(0, 14);
  await mapLimit(ordered, 4, async (src) => {
    if (found.size > 0) return;
    const code = await fetchText(src, finalUrl, 4 << 20, 6000);
    if (code) collectFromText(code, src, found, 'script');
  });

  if (found.size === 0) {
    return { ok: false, reason: 'no-media', pageTitle, detail: `页面和 ${ordered.length} 个脚本里没有发现媒体地址` };
  }
  // 页面脚本里写死的地址，是浏览器带着页面 Referer 去请求的 —— 这里原样带上
  const candidates = [...found.values()].slice(0, 12)
    .map((c) => ({ ...c, headers: { Referer: finalUrl, 'User-Agent': SNIFF_UA } }));
  return { ok: true, via: 'static', pageTitle, candidates, drm: false };
}

/* ------------------------------------------------------------------ 浏览器嗅探 */

export function findBrowser(explicit) {
  const candidates = [
    explicit,
    process.env.VIDEO_BROWSER_PATH,
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    process.env.ProgramFiles && join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env['PROGRAMFILES(X86)'] && join(process.env['PROGRAMFILES(X86)'], 'Google', 'Chrome', 'Application', 'chrome.exe'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

/** 极简 CDP 客户端：只需要"发命令 + 收事件"。 */
class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = [];
    ws.onmessage = (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}`));
        else p.resolve(msg.result);
        return;
      }
      for (const fn of this.listeners) fn(msg);
    };
  }

  on(fn) { this.listeners.push(fn); }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`CDP 超时：${method}`)); }, 20000);
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
}

/** 让页面里的视频播起来：静音播放 + 点一圈常见的播放按钮。 */
const PLAY_JS = `(() => {
  const vs = [...document.querySelectorAll('video')];
  for (const v of vs) {
    try { v.muted = true; v.setAttribute('muted', ''); const p = v.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
  }
  const sel = ['.vjs-big-play-button', '.video-js .vjs-play-control', '.prism-big-play-btn', '.plyr__control--overlaid',
    '.dplayer-play-icon', '.xgplayer-start', '.shaka-play-button', '.bmpui-ui-playbacktoggle-overlay',
    '[class*="play-btn"]', '[class*="playBtn"]', '[class*="big-play"]', '[aria-label="播放"]', 'button[title="Play"]'];
  let clicked = 0;
  for (const s of sel) { for (const el of document.querySelectorAll(s)) { try { el.click(); clicked += 1; } catch (e) {} } }
  for (const v of vs) { try { v.click(); clicked += 1; } catch (e) {} }
  return clicked;
})()`;

const VIDEO_INFO_JS = `(() => JSON.stringify({
  title: document.title,
  drm: [...document.querySelectorAll('video')].some((v) => v.mediaKeys != null),
  videos: [...document.querySelectorAll('video')].map((v) => ({ src: v.src, currentSrc: v.currentSrc, duration: v.duration })),
}))()`;

function pickHeaders(headers = {}) {
  const get = (name) => {
    const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
    return key ? headers[key] : undefined;
  };
  const out = {};
  for (const name of ['Referer', 'User-Agent', 'Cookie', 'Origin']) {
    const value = get(name.toLowerCase());
    if (value) out[name] = String(value);
  }
  return out;
}

/**
 * 用无头浏览器打开页面、点播放，把播放器实际请求的媒体地址记下来。
 * @returns {Promise<{ok:boolean, via:'browser', pageTitle?:string, candidates?:Array, drm?:boolean, reason?:string, detail?:string}>}
 */
export async function browserSniff(url, {
  browserPath, timeoutMs = 25000, headless = true, onProgress,
} = {}) {
  const browser = findBrowser(browserPath);
  if (!browser) {
    return { ok: false, reason: 'no-browser', detail: '没有找到 Edge / Chrome；可在 config.json 的 browserPath 里指定浏览器可执行文件' };
  }
  if (typeof WebSocket !== 'function') {
    return { ok: false, reason: 'no-websocket', detail: `当前 Node（${process.version}）没有内置 WebSocket，浏览器嗅探需要 Node 22 以上` };
  }
  let page;
  try { page = assertPublic(url); } catch (error) { return { ok: false, reason: 'bad-url', detail: error.message }; }

  const profile = await mkdtemp(join(tmpdir(), 'video-sniff-'));
  const child = spawnBrowser(browser, profile, headless);
  const exited = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve); });
  let ws = null;
  try {
    onProgress?.('正在启动无头浏览器…');
    const portFile = join(profile, 'DevToolsActivePort');
    let port = 0;
    let wsPath = '';
    for (let i = 0; i < 120 && !port; i += 1) {
      try {
        const [p, path] = (await readFile(portFile, 'utf8')).split('\n');
        port = Number(p);
        wsPath = (path ?? '').trim();
      } catch {
        await sleep(150);
      }
    }
    if (!port) throw new Error('浏览器没有在 15 秒内打开调试端口');
    ws = new WebSocket(`ws://127.0.0.1:${port}${wsPath || '/devtools/browser'}`);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时')), 8000);
      ws.onopen = () => { clearTimeout(timer); resolve(); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('无法连接浏览器调试端口')); };
    });

    const cdp = new Cdp(ws);
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const S = (method, params = {}) => cdp.send(method, params, sessionId);

    const requests = new Map();
    const cands = new Map();
    let licenseSeen = false;
    cdp.on((msg) => {
      if (msg.sessionId !== sessionId || !msg.method) return;
      const p = msg.params ?? {};
      if (msg.method === 'Network.requestWillBeSent') {
        const req = p.request ?? {};
        const rec = requests.get(p.requestId) ?? {};
        rec.url = req.url;
        rec.headers = { ...(rec.headers ?? {}), ...(req.headers ?? {}) };
        requests.set(p.requestId, rec);
        if (LICENSE_RE.test(req.url ?? '')) licenseSeen = true;
      } else if (msg.method === 'Network.requestWillBeSentExtraInfo') {
        const rec = requests.get(p.requestId);
        if (rec) rec.headers = { ...rec.headers, ...(p.headers ?? {}) };
      } else if (msg.method === 'Network.responseReceived') {
        const resp = p.response ?? {};
        const mime = String(resp.mimeType ?? '');
        if (!looksLikeMedia(resp.url, mime) || !isPublicHttpUrl(resp.url)) return;
        if (isSegment(resp.url, mime)) return;
        const rec = requests.get(p.requestId);
        if (!cands.has(resp.url)) {
          cands.set(resp.url, {
            url: resp.url, kind: kindOf(resp.url, mime), mimeType: mime,
            headers: pickHeaders(rec?.headers), bytes: 0, done: false, source: 'network', status: resp.status,
          });
        }
      } else if (msg.method === 'Network.loadingFinished') {
        const rec = requests.get(p.requestId);
        const cand = rec && cands.get(rec.url);
        if (cand) { cand.bytes = Math.max(cand.bytes, p.encodedDataLength ?? 0); cand.done = true; }
      }
    });

    await S('Network.enable', {});
    await S('Page.enable', {});
    await S('Runtime.enable', {});
    onProgress?.('页面已打开，等待播放器请求视频…');
    await S('Page.navigate', { url: page });

    const started = Date.now();
    let triedPlay = 0;
    let firstHitAt = 0;
    for (;;) {
      await sleep(250);
      const now = Date.now();
      const elapsed = now - started;
      const list = [...cands.values()];
      // "抓到了"的判据：出现了流清单，或者一个渐进式文件已经下了 1.5MB / 下完了
      const ready = list.some((c) => c.kind !== 'file') || list.some((c) => c.done || c.bytes > 1_500_000);
      if (ready && !firstHitAt) firstHitAt = now;
      if (firstHitAt && now - firstHitAt > 2500) break;       // 再等一小会儿，把多码率的兄弟变体也收进来
      // 5 秒还没动静 → 帮它点一次播放（最多三次）
      if (!ready && elapsed > 5000 * (triedPlay + 1) && triedPlay < 3) {
        triedPlay += 1;
        await S('Runtime.evaluate', { expression: PLAY_JS, returnByValue: true, userGesture: true }).catch(() => null);
      }
      if (elapsed > timeoutMs) break;
    }

    // <video> 元素自己知道的地址（还没来得及请求的那种）也算候选
    let pageTitle = null;
    let drm = licenseSeen;
    try {
      const info = await S('Runtime.evaluate', { expression: VIDEO_INFO_JS, returnByValue: true, userGesture: true });
      const parsed = JSON.parse(info?.result?.value ?? 'null');
      pageTitle = parsed?.title || null;
      drm = drm || Boolean(parsed?.drm);
      for (const v of parsed?.videos ?? []) {
        for (const src of [v.currentSrc, v.src]) {
          if (typeof src !== 'string' || !looksLikeMedia(src) || !isPublicHttpUrl(src)) continue;
          if (!cands.has(src)) cands.set(src, { url: src, kind: kindOf(src), mimeType: '', headers: pickHeaders({ Referer: page }), bytes: 0, done: false, source: 'video-element' });
        }
      }
    } catch { /* 拿不到不影响结果 */ }

    await S('Runtime.evaluate', { expression: 'document.querySelectorAll("video").forEach((v) => { try { v.pause(); } catch (e) {} })' }).catch(() => {});
    await cdp.send('Browser.close').catch(() => {});

    const candidates = [...cands.values()].slice(0, 12);
    if (candidates.length === 0) {
      return { ok: false, via: 'browser', reason: 'no-media', pageTitle, drm, detail: '页面播放时没有发出任何媒体请求（可能需要登录，或视频要手动滑到才出现）' };
    }
    return { ok: true, via: 'browser', pageTitle, candidates, drm };
  } catch (error) {
    return { ok: false, via: 'browser', reason: 'error', detail: String(error?.message ?? error).slice(0, 200) };
  } finally {
    try { ws?.close(); } catch { /* 已关闭 */ }
    if (child.exitCode === null) child.kill();
    await Promise.race([exited, sleep(3000)]);
    for (let i = 0; i < 4; i += 1) {
      const gone = await rm(profile, { recursive: true, force: true }).then(() => true, () => false);
      if (gone) break;
      await sleep(500);
    }
  }
}

/**
 * 启动一个"干净"的浏览器：全新的临时配置目录（不带你任何登录态）、静音、允许自动播放。
 * --remote-debugging-port=0 表示随机端口，实际端口写在该配置目录的 DevToolsActivePort 文件里。
 */
function spawnBrowser(browser, profile, headless) {
  return spawn(browser, [
    ...(headless ? ['--headless=new'] : []),
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync',
    '--mute-audio', '--autoplay-policy=no-user-gesture-required',
    '--disable-background-networking', '--disable-component-update', '--disable-default-apps',
    '--disable-features=Translate,OptimizationHints,MediaRouter',
    '--window-size=1280,720',
    `--user-agent=${SNIFF_UA}`,
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
}

/* ------------------------------------------------------------------ 统一入口 */

/** 先静态、后浏览器。 */
export async function sniffMedia(url, { browserPath, timeoutMs = 25000, headless = true, onProgress } = {}) {
  const st = await staticSniff(url).catch((error) => ({ ok: false, reason: 'error', detail: error.message }));
  if (st.ok) return st;
  const b = await browserSniff(url, { browserPath, timeoutMs, headless, onProgress });
  return b.ok ? b : { ...b, detail: `静态嗅探（${st.reason}）与浏览器嗅探（${b.reason}）都没找到媒体地址` };
}

/** 用 ffprobe 远程读每个候选的分辨率 / 时长（带 Referer / UA），读不出来就留空。 */
export async function probeCandidates(candidates, { ffprobe = 'ffprobe', max = 4, timeoutMs = 15000 } = {}) {
  const list = (candidates ?? []).slice(0, max);
  return Promise.all(list.map(async (cand) => {
    const h = cand.headers ?? {};
    const args = ['-v', 'error', '-user_agent', h['User-Agent'] || SNIFF_UA];
    if (h.Referer) args.push('-headers', `Referer: ${h.Referer}\r\n`);
    if (h.Cookie) args.push('-cookies', h.Cookie);
    try {
      const { stdout } = await execFileAsync(ffprobe, [...args, '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,codec_type:format=duration,size', '-of', 'json', cand.url],
      { timeout: timeoutMs, maxBuffer: 4 << 20, windowsHide: true });
      const json = JSON.parse(stdout);
      const sizes = (json.streams ?? [])
        .map((s) => ({ w: Number(s.width) || 0, h: Number(s.height) || 0 }))
        .filter((s) => s.w && s.h);
      const shortSides = [...new Set(sizes.map((s) => Math.min(s.w, s.h)))].sort((a, b) => a - b);
      const top = sizes.slice().sort((a, b) => Math.min(b.w, b.h) - Math.min(a.w, a.h))[0];
      return {
        ...cand,
        width: top?.w ?? null, height: top?.h ?? null,
        shortSide: top ? Math.min(top.w, top.h) : null,
        heights: shortSides,
        duration: Number(json.format?.duration) || null,
        size: Number(json.format?.size) || null,
      };
    } catch {
      return { ...cand, width: null, height: null, shortSide: null, heights: [], duration: null, size: null };
    }
  }));
}

/**
 * 从候选里挑两个变体：scan（用来下载、扫描，够用就行）和 zoom（高清细看时远程取帧）。
 * - 流清单（m3u8 / mpd）自带多码率：一份地址两个用途，按清晰度选轨。
 * - 渐进式文件：最低的那档（≥360p）做扫描副本，最高的那档给 zoom。
 * 时长不到最长候选一半的，当成片头 / 广告片扔掉。
 */
export function pickVariants(probed) {
  const cands = (probed ?? []).filter((c) => c?.url);
  if (cands.length === 0) return null;
  const maxDur = Math.max(0, ...cands.map((c) => c.duration ?? 0));
  const same = cands.filter((c) => !(maxDur > 30 && (c.duration ?? maxDur) < maxDur * 0.5));
  const list = same.length ? same : cands;

  const manifests = list.filter((c) => c.kind === 'hls' || c.kind === 'dash');
  if (manifests.length > 0) {
    const m = manifests.sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0))[0];
    const heights = m.heights?.length ? m.heights : (m.shortSide ? [m.shortSide] : []);
    const low = heights.filter((h) => h >= 360).sort((a, b) => a - b)[0] ?? heights[0] ?? null;
    const high = heights[heights.length - 1] ?? null;
    return { kind: 'manifest', scan: { ...m, height: low }, zoom: { ...m, height: high }, duration: m.duration ?? maxDur, heights, maxHeight: high };
  }

  const rank = (c) => (c.shortSide ?? 0) * 1e12 + (c.size ?? c.bytes ?? 0);
  const files = list.slice().sort((a, b) => rank(a) - rank(b));
  const scan = files.find((c) => (c.shortSide ?? 0) >= 360) ?? files[0];
  const zoom = files[files.length - 1];
  const heights = [...new Set(files.map((c) => c.shortSide).filter(Boolean))].sort((a, b) => a - b);
  return { kind: 'files', scan, zoom, duration: zoom?.duration ?? maxDur, heights, maxHeight: zoom?.shortSide ?? null };
}
