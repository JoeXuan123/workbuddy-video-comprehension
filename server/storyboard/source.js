/**
 * source.js — 「输入 → 本地文件」的统一入口（管线和工具都只调这一个）。
 *
 * 在 fetch.js（移植自 dsh-video-storyboard 的 yt-dlp 取流层）外面加一层"页面嗅探"兜底：
 *   1. 这条链接之前已经靠嗅探下过 → 直接命中缓存（meta.json 里记着实际文件名）；
 *   2. yt-dlp 认得 → 走 fetch.js 原路（格式选择、站点字幕、高清直链都在那边）；
 *   3. yt-dlp 认不出（Unsupported URL 等）→ 页面嗅探：静态（脚本 / HTML 里的媒体直链）
 *      → 无头浏览器（真实播放器的网络请求），拿到媒体地址后直接下载。
 *
 * 1 和 2 是**并行**的：静态嗅探只要一两秒，等 yt-dlp 明确失败时它多半已经有结果了。
 */

import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { fetchMedia, probeUrl } from './fetch.js';
import { assertFetchableUrl, isHttpUrl, normalizeUrl } from './url.js';
import { fileExists, mediaDir, mediaKey, mediaMaxBytes, pruneMedia } from './media-store.js';
import { DEFAULT_UA, discoverYtdlp, explainYtdlpError, runProcess } from './ytdlp.js';
import { DEFAULT_FFMPEG, DEFAULT_FFPROBE } from './binaries.js';
import { probeVideo } from './probe.js';
import { browserSniff, pickVariants, probeCandidates, staticSniff } from '../sniff.mjs';
import { CONFIG } from '../env.mjs';

/** normalizeUrl(页面链接) → { at, found, variants }。只活在进程内存里：嗅到的媒体地址可能带签名。 */
const sniffed = new Map();
/** normalizeUrl(页面链接) → { mediaDir }：哪条链接的缓存目录在哪，用于重开进程后重建上面的记录 */
const flow = new Map();

const AUDIO_EXTS = new Set(['.m4a', '.m4b', '.mp3', '.aac', '.opus', '.ogg', '.oga', '.wav', '.flac', '.weba']);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const sniffEnabled = (opts = {}) => opts.sniff !== false && CONFIG.sniff !== false;
const browserOpts = (opts = {}) => ({
  browserPath: process.env.VIDEO_BROWSER_PATH || undefined, timeoutMs: 25000, onProgress: opts.onProgress,
});

function sniffError(message) {
  const error = new Error(message);
  error.code = 'SNIFF_FAILED';
  return error;
}

/** yt-dlp 的失败是不是"这个站点它不认识"。只有这种情况才值得开浏览器去嗅探。 */
const looksUnsupported = (reason) => /Unsupported URL|no video formats|not supported by the installed yt-dlp/i.test(reason);

/**
 * yt-dlp 失败后还要不要继续嗅探。
 * 站点本身是 yt-dlp 认识的（只是限流 412 / 要登录 / 网络抖动）：嗅探帮不上忙，把原因原样报出去，
 * 否则会白开一次浏览器，还把真正的原因（"稍后重试"）盖掉。
 * 例外：静态嗅探已经找到了媒体地址（比如页面里另有一条内嵌视频），那就用它。
 */
function shouldContinueSniffing(reason, staticOk) {
  if (staticOk) return true;
  return looksUnsupported(reason);
}

/** 已经靠嗅探下过这条链接 → 直接给缓存 */
async function sniffedHit(input, opts = {}) {
  const key = normalizeUrl(input);
  const dir = join(mediaDir(), mediaKey(key, opts.scanHeight ?? 360));
  const v = await readSniffMeta(dir);
  if (!v) return null;
  flow.set(key, { mediaDir: dir, at: Date.now() });   // 高清地址走 frameSourceOf 现取现寻
  return {
    path: join(dir, v.meta.file),
    source: { ...v.meta, cached: true },
    frameSource: await frameSourceFromMeta(v.meta, v.meta.url || input).catch(() => null),
  };
}

/** 读某条链接下载缓存里的 meta（嗅探来的才有 sniffed 标记） */
async function readSniffMeta(dir) {
  try {
    const meta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8'));
    if (!meta?.sniffed || typeof meta.file !== 'string') return null;
    if (!(await fileExists(join(dir, meta.file)))) return null;
    return { meta };
  } catch {
    return null;
  }
}

/** 从 meta 里存的候选（或页面地址重新嗅探一遍）拿高清地址；静态嗅探很便宜 */
async function frameSourceFromMeta(meta, pageUrl) {
  const cands = Array.isArray(meta.sniffCandidates) ? meta.sniffCandidates : [];
  if (cands.length > 0) return frameSourceOf(pageUrl, { variants: pickVariants(cands) });
  const st = await staticSniff(pageUrl);
  if (!st.ok) return null;
  const probed = await probeCandidates(st.candidates, { ffprobe: DEFAULT_FFPROBE });
  return frameSourceOf(pageUrl, { variants: pickVariants(probed) });
}

async function rememberSniffed(key, found) {
  const probed = await probeCandidates(found.candidates, { ffprobe: DEFAULT_FFPROBE });
  const variants = pickVariants(probed);
  if (!variants) throw sniffError('页面嗅探找到了媒体地址，但都读不出来（可能已过期、需要登录，或是 DRM 加密流）');
  const rec = { at: Date.now(), found: { ...found, candidates: probed }, variants };
  sniffed.set(key, rec);
  return rec;
}

/** zoom 远程取高清帧用的高清地址（嗅探来的）：从内存或缓存目录的 meta 里取，都取不到就返回 null。 */
async function frameSourceOf(input, rec) {
  let r = rec ?? sniffed.get(normalizeUrl(input));
  if (!r) {
    const entry = flow.get(normalizeUrl(input));
    const meta = entry ? (await readSniffMeta(entry.mediaDir))?.meta : null;
    if (meta) {
      const url = meta.url || input;
      const st = Array.isArray(meta.sniffCandidates) ? { candidates: meta.sniffCandidates } : await staticSniff(url);
      if (!st?.ok) return null;
      const probed = await probeCandidates(st.candidates, { ffprobe: DEFAULT_FFPROBE });
      r = { variants: pickVariants(probed) };
      sniffed.set(normalizeUrl(input), { at: Date.now(), variants: r.variants });
    }
  }
  if (!r?.variants) return null;
  const z = r.variants.zoom;
  if (!z?.url || z.url === r.variants?.scan?.url) return null;   // 和扫描副本同一个文件：直接用本地副本
  const h = z.headers ?? {};
  return {
    uri: z.url, userAgent: h['User-Agent'] || DEFAULT_UA, referer: h.Referer ?? null,
    cookie: h.Cookie ?? null, origin: h.Origin ?? null,
    height: z.height ?? null, expiresAt: Date.now() + 60 * 60_000,
  };
}

/** 给"没保存高清地址"的情况补一次嗅探（静态嗅探很便宜）；拿不到就返回 null，调用方退回本地副本。 */
export async function frameSourceFor(input, opts = {}) {
  if (!isHttpUrl(input)) return null;
  const key = normalizeUrl(input);
  try {
    const hit = sniffed.get(key);
    if (hit && Date.now() - hit.at < 60 * 60_000) return frameSourceOf(input, hit);
    if (!flow.has(key)) {
      const st = await staticSniff(input);
      if (!st.ok) return null;
      const rec = await rememberSniffed(key, st);
      flow.set(key, { mediaDir: null, at: Date.now() });
      return frameSourceOf(input, rec);
    }
    return frameSourceOf(input);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ 嗅探结果的下载 */

function mediaHeaders(cand) {
  const h = cand.headers ?? {};
  return {
    'User-Agent': h['User-Agent'] || DEFAULT_UA,
    ...(h.Referer ? { Referer: h.Referer } : {}),
    ...(h.Cookie ? { Cookie: h.Cookie } : {}),
    ...(h.Origin ? { Origin: h.Origin } : {}),
  };
}

/** yt-dlp 的进度行 → onProgress */
function progressTap(onProgress) {
  let tail = '';
  return (chunk) => {
    if (!onProgress) return;
    tail = (tail + chunk.toString()).slice(-600);
    const all = [...tail.matchAll(/\[download\]\s+([\d.]+)% of\s+~?\s*([\d.]+\w+)(?:.*?ETA\s+([0-9:]+))?/g)];
    const m = all[all.length - 1];
    if (m) onProgress({ phase: 'download', percent: Number(m[1]), size: m[2], eta: m[3] ?? null });
  };
}

/** 渐进式文件（mp4 等）：自己下。支持断点续传（Range），最多重试 4 次。 */
async function downloadHttp(cand, destDir, { onProgress, timeoutMs = 30 * 60_000 } = {}) {
  const ext = (/\.(mp4|m4v|webm|mov|flv|mkv)(\?|$)/i.exec(cand.url.split('#')[0])?.[1] || 'mp4').toLowerCase();
  const dest = join(destDir, `video.${ext}`);
  const part = `${dest}.part`;
  for (let attempt = 1; ; attempt += 1) {
    let have = 0;
    try { have = (await stat(part)).size; } catch { have = 0; }
    const headers = mediaHeaders(cand);
    if (have > 0) headers.Range = `bytes=${have}-`;
    try {
      const res = await fetch(cand.url, { headers, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const append = have > 0 && res.status === 206;
      const total = (append ? have : 0) + (Number(res.headers.get('content-length')) || 0);
      let got = append ? have : 0;
      let last = 0;
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          got += chunk.length;
          if (onProgress && Date.now() - last > 600) {
            last = Date.now();
            onProgress({ phase: 'download', percent: total ? (got / total) * 100 : null, bytes: got, total });
          }
          cb(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body), counter, createWriteStream(part, { flags: append ? 'a' : 'w' }));
      if (total && got < total) throw new Error(`连接中断（${(got / 1048576).toFixed(0)}/${(total / 1048576).toFixed(0)} MB）`);
      await rename(part, dest);
      return { path: dest, bytes: got };
    } catch (error) {
      if (attempt >= 4) throw new Error(`下载失败：${error.message}`);
      await sleep(1000 * attempt);
    }
  }
}

async function biggestVideo(dir) {
  let best = null;
  for (const name of await readdir(dir).catch(() => [])) {
    if (/\.(part|ytdl|temp)$/i.test(name)) continue;
    if (AUDIO_EXTS.has(name.slice(name.lastIndexOf('.')).toLowerCase())) continue;
    try {
      const st = await stat(join(dir, name));
      if (st.isFile() && st.size > 0 && (!best || st.size > best.bytes)) best = { path: join(dir, name), bytes: st.size };
    } catch { /* 半成品 */ }
  }
  return best;
}

/** 流清单（HLS / DASH）：交给 yt-dlp；它兜不住（清单变体怪、分片过期…）再让 ffmpeg 直接读流。 */
async function downloadStream(cand, destDir, { onProgress } = {}) {
  const tool = await discoverYtdlp({});
  const h = cand.headers ?? {};
  const cap = cand.height ? `bv*[height<=${cand.height}]+ba/b[height<=${cand.height}]/` : '';
  const args = ['--no-warnings', '--no-playlist', '--newline', '--retries', '3', '--fragment-retries', '5', '--continue',
    ...(isAbsolute(DEFAULT_FFMPEG) ? ['--ffmpeg-location', DEFAULT_FFMPEG] : []),
    '--user-agent', h['User-Agent'] || DEFAULT_UA,
    ...(h.Referer ? ['--referer', h.Referer] : []),
    ...(h.Cookie ? ['--add-header', `Cookie:${h.Cookie}`] : []),
    ...(h.Origin ? ['--add-header', `Origin:${h.Origin}`] : []),
    ...(cap ? ['-f', `${cap}b`] : []),
    '-o', join(destDir, 'video.%(ext)s'), cand.url];
  const out = await runProcess(tool, args, { timeoutMs: 30 * 60_000, onOutput: progressTap(onProgress) });
  if (out.code === 0) {
    const best = await biggestVideo(destDir);
    if (best) return best;
  }
  const dest = join(destDir, 'video.mp4');
  const ff = await runProcess({ bin: DEFAULT_FFMPEG, prefix: [] }, [
    '-nostdin', '-y', '-loglevel', 'error', '-user_agent', h['User-Agent'] || DEFAULT_UA,
    ...(h.Referer ? ['-referer', h.Referer] : []), '-i', cand.url, '-c', 'copy', '-movflags', '+faststart', dest,
  ], { timeoutMs: 30 * 60_000 });
  if (ff.code === 0 && await fileExists(dest)) return { path: dest, bytes: (await stat(dest)).size };
  throw new Error(`流媒体下载失败：${explainYtdlpError(out.stderr, out.code)}`);
}

async function fetchSniffed(input, rec, opts = {}) {
  const scanHeight = opts.scanHeight ?? 360;
  const key = normalizeUrl(input);
  const scan = rec.variants.scan;
  const dir = join(mediaDir(), mediaKey(key, scanHeight));
  const tmp = `${dir}.part`;
  await mkdir(tmp, { recursive: true });
  opts.onProgress?.({
    phase: 'sniff',
    message: `已找到视频地址（${rec.found.via === 'browser' ? '浏览器嗅探' : '页面脚本'}），开始下载…`,
  });
  try {
    const out = scan.kind === 'file'
      ? await downloadHttp(scan, tmp, { onProgress: opts.onProgress })
      : await downloadStream(scan, tmp, { onProgress: opts.onProgress });
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);       // 整个目录一起落位，不留"下了一半"的半成品被当成命中
    // 目录已改名：返回的必须是落位后的新路径（后面的探测、缓存保护都用它）
    const file = join(dir, basename(out.path));
    const info = await probeVideo(file).catch(() => null);
    const maxH = rec.variants.maxHeight ?? scan.height ?? null;
    const source = {
      kind: 'url', sniffed: true, sniffVia: rec.found.via, url: input, cached: false, bytes: out.bytes,
      scanHeight, scanActual: scan.height ?? scanHeight, maxAvailable: maxH,
      availableHeights: rec.variants.heights ?? [], zoomTarget: Math.max(maxH ?? 0, scan.height ?? 0) || scanHeight,
      title: rec.found.pageTitle ?? null,
      duration: info?.duration ?? rec.variants.duration ?? null,
      auth: 'sniffed', file: basename(out.path),
      // 候选地址只进缓存文件，供下次（或重启后）重新定位高清流；带签名的链接会自然过期，过期就现嗅一次
      sniffCandidates: (rec.found.candidates ?? []).map((c) => ({ url: c.url, kind: c.kind, heights: c.heights, height: c.height, shortSide: c.shortSide, duration: c.duration, size: c.size, headers: c.headers })),
      ...(rec.found.drm ? { drm: true } : {}),
    };
    await writeFile(join(dir, 'meta.json'), JSON.stringify(source, null, 0), 'utf8').catch(() => {});
    rec.at = Date.now();
    flow.set(key, { mediaDir: dir, at: Date.now() });
    await pruneMedia({ dir: mediaDir(), maxBytes: mediaMaxBytes() }).catch(() => {});
    return { path: out.path, source, frameSource: await frameSourceOf(input, rec) };
  } catch (error) {
    // 失败时保留 .part 目录供断点续传；由媒体缓存按时间淘汰
    throw new Error(`${error.message}${rec.found.drm ? '（这个页面有 DRM 许可证请求，视频很可能是加密流）' : ''}`);
  }
}

/* ------------------------------------------------------------------ 对外：解析与探测 */

/**
 * 管线唯一要调的函数：本地路径原样返回，链接则换成本地文件。
 * @returns {Promise<{path:string, source:object|null, frameSource:object|null}>}
 */
export async function resolveInput(input, opts = {}) {
  if (!isHttpUrl(input)) return { path: input, source: null, frameSource: null };
  assertFetchableUrl(input);
  const hit = await sniffedHit(input, opts);
  if (hit) return hit;

  const useSniff = sniffEnabled(opts);
  const [ref, st] = await Promise.allSettled([
    fetchMedia(input, opts),
    useSniff ? staticSniff(input) : Promise.resolve({ ok: false, reason: 'off' }),
  ]);
  if (ref.status === 'fulfilled') return ref.value;

  const reason = String(ref.reason?.message ?? ref.reason);
  // yt-dlp 没装 / 站点明确要登录：嗅探也帮不上忙（不带登录态），把原因原样报出去
  if (ref.reason?.code === 'YTDLP_MISSING' || /signed-in session|Sign in to confirm/i.test(reason)) throw ref.reason;
  if (!useSniff) throw ref.reason;
  // 站点是 yt-dlp 认识的、只是这次限流 / 抖动：不开浏览器，直接把真正的原因报出去
  if (!shouldContinueSniffing(reason, st.status === 'fulfilled' && st.value?.ok)) throw ref.reason;

  const key = normalizeUrl(input);
  try {
    if (!(st.status === 'fulfilled' && st.value?.ok)) {
      opts.onProgress?.({ phase: 'sniff', message: '正在用无头浏览器打开页面、嗅探视频地址…' });
    }
    const found = st.status === 'fulfilled' && st.value?.ok
      ? st.value
      : await browserSniff(input, browserOpts(opts));
    if (!found.ok) {
      throw sniffError(`这个页面里没有找到可播放的视频（${found.reason}${found.detail ? `：${found.detail}` : ''}）。`
        + '常见原因：需要登录、DRM 加密流、或页面本身没有视频。');
    }
    const rec = await rememberSniffed(key, { ...found, via: found.via ?? 'browser' });
    return await fetchSniffed(input, rec, opts);
  } catch (error) {
    if (error?.code === 'SNIFF_FAILED') throw sniffError(`${reason}\n[页面嗅探] ${error.message}`);
    throw error;
  }
}

/**
 * 只探测、不下载（video_probe 用）。
 * @returns {Promise<{remote:object}|{local:object}>}
 */
export async function probeInput(input, opts = {}) {
  if (!isHttpUrl(input)) return { local: { ...(await probeVideo(input)), path: input } };
  assertFetchableUrl(input);
  const hit = await sniffedHit(input, opts);
  if (hit) {
    // 进程刚起来时内存里没有记录：用 meta 里存的候选（没有就现做一次静态嗅探）
    const rec = sniffed.get(normalizeUrl(input))
      ?? await frameSourceFromMeta(hit.source, hit.source.url || input).then((fs) => (fs ? sniffed.get(normalizeUrl(input)) : null))
      ?? null;
    return { remote: toRemoteProbe(input, rec, hit.source) };
  }
  const useSniff = sniffEnabled(opts);
  const [ref, st] = await Promise.allSettled([
    probeUrl(input, opts),
    useSniff ? staticSniff(input) : Promise.resolve({ ok: false, reason: 'off' }),
  ]);
  if (ref.status === 'fulfilled') return { remote: ref.value };
  const reason = String(ref.reason?.message ?? ref.reason);
  if (ref.reason?.code === 'YTDLP_MISSING' || /signed-in session|Sign in to confirm/i.test(reason)) throw ref.reason;
  if (!useSniff) throw ref.reason;
  // 同 resolveInput：认识的站点只是这次限流 / 抖动，就别开浏览器了
  if (!shouldContinueSniffing(reason, st.status === 'fulfilled' && st.value?.ok)) throw ref.reason;

  try {
    const found = st.status === 'fulfilled' && st.value?.ok
      ? st.value
      : await browserSniff(input, browserOpts(opts));
    if (!found.ok) {
      throw sniffError(`这个页面里没有找到可播放的视频（${found.reason}${found.detail ? `：${found.detail}` : ''}）。`);
    }
    const key = normalizeUrl(input);
    const rec = await rememberSniffed(key, { ...found, via: found.via ?? 'browser' });
    return { remote: toRemoteProbe(input, rec, null) };
  } catch (error) {
    if (error?.code === 'SNIFF_FAILED') throw sniffError(`${reason}\n[页面嗅探] ${error.message}`);
    throw error;
  }
}

function toRemoteProbe(input, rec, cached) {
  const v = rec?.variants ?? null;
  const cands = rec?.found?.candidates ?? cached?.sniffCandidates ?? [];
  const sizes = cands.map((c) => [
    c.shortSide ? `${c.shortSide}p` : null,
    c.kind && c.kind !== 'file' ? '自适应流' : null,
    c.size ? `≈ ${(c.size / 1048576).toFixed(0)} MB` : null,
  ].filter(Boolean).join(' ')).filter((s) => s !== '');
  return {
    url: input,
    sniffed: true,
    sniffVia: rec?.found?.via ?? cached?.sniffVia ?? null,
    title: rec?.found?.pageTitle ?? cached?.title ?? null,
    duration: v?.duration ?? cached?.duration ?? null,
    heights: v?.heights ?? cached?.availableHeights ?? [],
    maxHeight: v?.maxHeight ?? cached?.maxAvailable ?? null,
    auth: 'sniffed',
    ...(cached ? { cached: true } : {}),
    ...(sizes.length ? { sizes } : {}),
    ...(rec?.found?.drm || cached?.drm ? { drm: true } : {}),
  };
}
