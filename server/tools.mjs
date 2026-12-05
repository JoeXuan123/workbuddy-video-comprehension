/**
 * tools.mjs — MCP 工具的 schema 与 handler。
 *
 * 参数契约移植自 dsh-video-storyboard 的 tool-spec.js（MIT, SAOS-3624）；
 * 去掉了 OCR / 热词 / ASR 配置这些与 WorkBuddy 无关的开关，
 * 新增 video_transcript：把宿主音频转写工具的结果回填到格子上（代替原实现里的本机 / 云端 ASR）。
 */

import { CONFIG, OUT_DIR } from './env.mjs';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { runStoryboard } from './storyboard/pipeline.js';
import { boardOptions } from './storyboard/board.js';
import { buildEvidence, formatForDetail, formatProbe, formatRemoteProbe } from './storyboard/format.js';
import { lookupCell } from './storyboard/cells.js';
import { cacheDir } from './storyboard/cache.js';
import { frameSourceFor, probeInput, resolveInput } from './storyboard/source.js';
import { isHttpUrl } from './storyboard/url.js';
import { resolveDirectUrl } from './storyboard/direct-url.js';
import { formatMatches, matchSegments, recallSegments, rememberSegments } from './storyboard/locate.js';
import { loadTranscriptFile } from './storyboard/transcript-file.js';
import {
  ensureAudioFile, parseHostTranscript, readStoredTranscript, writeStoredTranscript,
} from './storyboard/transcript.js';
import { protectMedia, unprotectMedia } from './storyboard/media-store.js';
import { probeVideo } from './storyboard/probe.js';

/** 参数不对 / 前置条件不满足：给模型看的提示，不是程序 bug */
class UserError extends Error {}

/* ------------------------------------------------------------------ 参数兜底校验 */

export function validateToolArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input 是必填的（本地路径或链接）');
  if (args.cells !== undefined && (!Number.isInteger(args.cells) || args.cells < 1 || args.cells > 16)) {
    problems.push('cells 必须是 1..16 的整数');
  }
  if (args.sheets !== undefined && (!Number.isInteger(args.sheets) || args.sheets < 1 || args.sheets > 16)) {
    problems.push('sheets 必须是 1..16 的整数');
  }
  if (args.from !== undefined && !(Number(args.from) >= 0)) problems.push('from 必须 >= 0');
  if (args.to !== undefined && args.from !== undefined && !(Number(args.to) > Number(args.from))) {
    problems.push('to 必须大于 from');
  }
  if (args.minGap !== undefined && !(Number(args.minGap) >= 0)) problems.push('minGap 必须 >= 0');
  if (args.transcript !== undefined && !['auto', 'off'].includes(args.transcript)) {
    problems.push("transcript 只能是 'auto' 或 'off'");
  }
  if (args.cellRange !== undefined) {
    const r = args.cellRange;
    if (!Array.isArray(r) || r.length !== 2 || r.some((v) => !Number.isInteger(v))) {
      problems.push('cellRange 必须是两个整数：[起始格, 结束格]');
    } else if (r[0] < 1 || r[1] < r[0]) {
      problems.push('cellRange 必须满足 1 <= 起始格 <= 结束格');
    }
  }
  if (args.textOnly !== undefined && typeof args.textOnly !== 'boolean') problems.push('textOnly 必须是布尔值');
  if (args.sourceHash !== undefined && typeof args.sourceHash !== 'boolean') problems.push('sourceHash 必须是布尔值');
  if (args.detail !== undefined && !['low', 'med', 'high'].includes(args.detail)) {
    problems.push("detail 只能是 'low'、'med' 或 'high'");
  }
  if (args.scanHeight !== undefined && (!Number.isInteger(args.scanHeight) || args.scanHeight < 120 || args.scanHeight > 2160)) {
    problems.push('scanHeight 必须是 120..2160 的整数');
  }
  return problems;
}

export function validateZoomArgs(args) {
  const problems = [];
  if (!args?.input || typeof args.input !== 'string') problems.push('input 是必填的（本地路径或链接）');
  const hasCell = args?.cellId !== undefined && args?.cellId !== null;
  if (!hasCell) {
    if (!(Number(args?.from) >= 0)) problems.push('from 必填且 >= 0（或者改传 cellId）');
    if (!(Number(args?.to) > 0)) problems.push('to 必填且 > 0（或者改传 cellId）');
  } else if (!Number.isInteger(args.cellId) || args.cellId < 1) {
    problems.push('cellId 必须是正整数');
  }
  if (args?.from !== undefined && args?.to !== undefined && !(Number(args.to) > Number(args.from))) {
    problems.push('to 必须大于 from');
  }
  if (args.cells !== undefined && (!Number.isInteger(args.cells) || args.cells < 1 || args.cells > 9)) {
    problems.push('cells 必须是 1..9 的整数');
  }
  if (args.minGap !== undefined && !(Number(args.minGap) >= 0)) problems.push('minGap 必须 >= 0');
  if (args.zoomHeight !== undefined && (!Number.isInteger(args.zoomHeight) || args.zoomHeight < 120 || args.zoomHeight > 2160)) {
    problems.push('zoomHeight 必须是 120..2160 的整数');
  }
  if (args.scanHeight !== undefined && (!Number.isInteger(args.scanHeight) || args.scanHeight < 120 || args.scanHeight > 2160)) {
    problems.push('scanHeight 必须是 120..2160 的整数');
  }
  if (args.transcript !== undefined && !['auto', 'off'].includes(args.transcript)) {
    problems.push("transcript 只能是 'auto' 或 'off'");
  }
  if (args.detail !== undefined && !['low', 'med', 'high'].includes(args.detail)) {
    problems.push("detail 只能是 'low'、'med' 或 'high'");
  }
  return problems;
}

/* ------------------------------------------------------------------ 进度文案 */

/** 管线各阶段的进度事件 → 一句给人看的话（"准备中"的状态靠它） */
function progressMapper(ctx, state = {}) {
  return (p) => {
    try {
      if (!p) return;
      if (p.phase === 'download') {
        const pct = Number.isFinite(p.percent) ? `${p.percent.toFixed(0)}%` : '…';
        ctx.update(`下载视频副本：${pct}${p.eta ? `，预计还需 ${p.eta}` : ''}`);
      } else if (p.phase === 'sniff') ctx.update(p.message);
      else if (p.phase === 'resolve') ctx.update('正在解析视频链接…');
      else if (p.phase === 'done') ctx.update('下载完成，准备分析画面…');
      else if (p.phase === 'audio') ctx.update(p.message ?? '正在抽取音频…');
      else if (p.phase === 'cache-hit') ctx.update('命中本地缓存，准备分析画面…');
      else if (typeof p.frames === 'number') {
        const sec = state.fps > 0 ? p.frames / state.fps : 0;
        ctx.update(`扫描画面（找镜头切点）：${sec.toFixed(0)}s${state.dur ? ` / ${state.dur.toFixed(0)}s` : ''}`);
      }
    } catch { /* 进度只是锦上添花 */ }
  };
}

const stamp = (seconds) => {
  const t = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(t / 60);
  const s = Math.floor(t - m * 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

/* ------------------------------------------------------------------ "上一次分镜"的参数 */

const normKey = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase();

/** 上一次分镜的窗口和格数参数是否与这次一致（一致才能沿用它的格位） */
const num0 = (v) => (Number(v) > 0 ? Number(v) : 0);
function samePlan(a, args, opts) {
  return Boolean(a) && num0(a.from) === num0(opts.from) && num0(a.to) === num0(opts.to)
    && (a.cells ?? 0) === (args.cells ?? 0) && (a.sheets ?? 0) === (args.sheets ?? 0)
    && (a.adaptive ?? true) === (opts.adaptive ?? true) && num0(a.minGap) === num0(opts.minGap);
}

async function loadBoards() {
  try {
    return JSON.parse(await readFile(join(cacheDir(), 'last-board.json'), 'utf8')) ?? {};
  } catch {
    return {};
  }
}

async function saveBoard(input, rec) {
  try {
    const all = await loadBoards();
    all[normKey(input)] = { ...rec, at: Date.now() };
    const keys = Object.keys(all).sort((a, b) => (all[b].at ?? 0) - (all[a].at ?? 0));
    for (const key of keys.slice(20)) delete all[key];
    await mkdir(cacheDir(), { recursive: true });
    await writeFile(join(cacheDir(), 'last-board.json'), JSON.stringify(all), 'utf8');
  } catch { /* 记不下来：回填时按默认参数重建 */ }
}

/* ------------------------------------------------------------------ 分镜 / 细看 */

async function runBoard(args, kind, ctx) {
  const problems = kind === 'zoom' ? validateZoomArgs(args) : validateToolArgs(args);
  if (problems.length > 0) throw new UserError(`参数不合法：${problems.join('；')}`);

  let from = args.from;
  let to = args.to;
  if (kind === 'zoom' && args.cellId !== undefined && args.cellId !== null) {
    const hit = await lookupCell(args.input, args.cellId);
    if (!hit) {
      throw new UserError(`找不到第 ${args.cellId} 格的记录。请先对这条视频调用 video_storyboard（用同一个 input），或直接传 from / to。`);
    }
    from = hit.from;
    to = hit.to;
  }

  const opts = boardOptions({ ...args, from, to }, { kind });
  const state = { fps: 0, dur: 0 };
  const fetchOptions = { ...opts.fetchOptions, sniff: true, onProgress: progressMapper(ctx, state) };

  // 先解析一次：拿到本地文件（任务期间保护它的缓存目录不被淘汰）和帧率（算扫描进度用）
  const pre = await resolveInput(args.input, fetchOptions);
  const info0 = await probeVideo(pre.path).catch(() => null);
  state.fps = info0?.fps ?? 0;
  state.dur = Math.max(0, (Number(to) > 0 ? Number(to) : info0?.duration ?? 0) - (Number(from) || 0));

  // 细看要从原始流取高清帧：嗅探来的页面有现成的高清地址；yt-dlp 站点用直链解析
  let frameSource = null;
  if (kind === 'zoom' && isHttpUrl(args.input)) {
    frameSource = pre.frameSource
      ?? await frameSourceFor(args.input, fetchOptions).catch(() => null)
      ?? await resolveDirectUrl(args.input, { ...fetchOptions, height: fetchOptions.zoomHeight }).catch(() => null);
  }

  // 分页重读（textOnly）时沿用上一次分镜的格位：只要窗口和格数参数一致，格号就和已出的图一致
  let reuse = null;
  if (kind === 'board' && opts.textOnly) {
    const last = (await loadBoards())[normKey(args.input)];
    if (last?.cells?.length && samePlan(last.opts, args, opts)) reuse = last.cells;
  }
  protectMedia(dirname(pre.path));
  let result;
  try {
    result = await runStoryboard({
      ...opts, fetchOptions, frameSource, cellMap: reuse, onProgress: progressMapper(ctx, state),
    });
  } finally {
    unprotectMedia(dirname(pre.path));
  }

  // 每一格的绝对时间：回填转写、分页重读时都沿用它，格号才不会和已经出过的图错位
  const cellMap = [];
  for (const sheet of result.sheets ?? []) {
    for (const c of sheet.cells ?? []) cellMap.push({ i: c.i, from: c.t_start, to: c.t_end });
  }

  // 图片落盘：MCP 结果里内联一份，同时给出路径（图片没直接显示时可用查看图片工具打开）
  const images = [];
  let evidencePath = null;
  if (result.sheets?.length) {
    const dir = join(OUT_DIR, ctx.jobId ?? 'board');
    await mkdir(dir, { recursive: true });
    for (const sheet of result.sheets) {
      const path = join(dir, `storyboard-${sheet.sheet}.png`);
      await writeFile(path, sheet.png);
      images.push({ path, width: sheet.width, height: sheet.height, sheet: sheet.sheet });
    }
    evidencePath = join(dir, 'storyboard.evidence.json');
    await writeFile(evidencePath, JSON.stringify(buildEvidence(result), null, 2), 'utf8');
  }

  const extra = [];
  if (images.length > 0) {
    extra.push('');
    extra.push(`图片文件（共 ${images.length} 张；如果图片没有直接显示出来，请用查看图片工具逐张打开）：`);
    for (const image of images) extra.push(`- ${image.path}${images.length > 1 ? `（第 ${image.sheet} 张）` : ''}`);
  }
  if (result.transcript?.audio) {
    extra.push('');
    extra.push('下一步（需要知道"说了什么"时）：这条视频没有字幕轨，音频已抽取到');
    extra.push(`  ${result.transcript.audio}`);
    extra.push('调用音频转写工具识别这个文件，再把返回的文本**原样**传给 video_transcript({ input, text })，台词就会对齐到每一格并长期保存。');
  }

  if (kind === 'board' && !opts.textOnly && cellMap.length) {
    // 短窗口的分镜不覆盖全片记录：多数时候紧接着的细看 / 回填指的是"那次完整看过"的格位。
    // 全片（或更长窗口）的分镜一定覆盖；短窗口只有在还没有记录、或它自己更长时才写入。
    const prev = (await loadBoards())[normKey(args.input)];
    const span = (m) => (m?.length ? m[m.length - 1].to - m[0].from : 0);
    if (!prev?.cells?.length || cellMap.length >= prev.cells.length || span(cellMap) >= span(prev.cells)) {
      await saveBoard(args.input, {
        detail: args.detail ?? 'med',
        cells: cellMap,
        opts: {
          input: args.input, from: opts.from, to: opts.to, cells: args.cells ?? 0, sheets: args.sheets ?? 0,
          pick: opts.pick, burn: opts.burn, minGap: opts.minGap, adaptive: opts.adaptive,
          fetchOptions: { cookies: args.cookies, allowAnonymous: args.allowAnonymous === true, scanHeight: opts.fetchOptions.scanHeight },
        },
      });
    }
  }

  const text = formatForDetail(result, {
    detail: args.detail, cellRange: kind === 'board' ? (args.cellRange ?? null) : null, evidencePath,
  });
  return { images, text: text + extra.join('\n') };
}

/* ------------------------------------------------------------------ 探测 */

async function runProbe(args, ctx) {
  if (!args?.input || typeof args.input !== 'string') throw new UserError('input 是必填的：本地视频路径或视频网页链接');
  const probed = await probeInput(args.input, {
    cookies: args.cookies, allowAnonymous: args.allowAnonymous === true, sniff: true, onProgress: progressMapper(ctx),
  });
  if (probed.remote) {
    let text = formatRemoteProbe(probed.remote);
    if (probed.remote.sniffed) {
      const lines = [
        `resolved by page sniffing (${probed.remote.sniffVia === 'browser' ? 'headless browser' : 'page scripts'}) — `
          + 'yt-dlp has no extractor for this site, so video_storyboard downloads the media file directly.',
      ];
      if (probed.remote.cached) lines.push('a local copy is already cached — the first storyboard will be fast.');
      if (probed.remote.sizes?.length) lines.push(`download size: ${probed.remote.sizes.join(', ')}`);
      if (probed.remote.drm) lines.push('!! DRM license requests were seen on this page — the stream may be encrypted and unreadable.');
      lines.push('note: no site subtitles for this page, so the transcript will come from audio transcription.');
      text += `\n${lines.join('\n')}`;
    }
    return { text };
  }
  return { text: await formatProbe(probed.local) };
}

/* ------------------------------------------------------------------ 转写回填 */

function noTranscriptText(audioFile) {
  const lines = ['这条视频还没有可用的台词（没有字幕轨，也还没有转写）。'];
  if (audioFile) {
    lines.push(`已抽出音频：${audioFile}`);
    lines.push('请用音频转写工具识别这个文件，再把返回的文本原样传给 video_transcript({ input, text })；之后台词会对齐到每一格，也可以用 video_locate 定位。');
  } else {
    lines.push('可以用 transcriptFile 传入一份已有的字幕 / 转写（SRT / VTT / JSON），或先调用 video_storyboard 抽出音频。');
  }
  return lines.join('\n');
}

async function ensureAudio(resolved) {
  const info = await probeVideo(resolved.path).catch(() => null);
  if (!info?.hasAudio) return null;
  return ensureAudioFile({
    input: resolved.path, duration: info.duration, audioCodec: info.audioCodec,
  });
}

/** 把已有转写在 from/to 窗口内的全文读出来（没有字幕轨时先试着取一次容器 / 站点字幕） */
async function dumpTranscript(args, ctx) {
  const resolved = await resolveInput(args.input, { cookies: args.cookies, sniff: true, onProgress: progressMapper(ctx) });
  let rec = await readStoredTranscript(resolved.path);
  let segments = rec?.segments ?? null;
  if (!segments) {
    const info = await probeVideo(resolved.path).catch(() => null);
    if (info?.hasSubtitle) {
      protectMedia(dirname(resolved.path));
      try {
        await runStoryboard({
          input: args.input, from: args.from, to: args.to, cells: 1, textOnly: true, encode: false,
          fetchOptions: { cookies: args.cookies, sniff: true },
        });
      } finally { unprotectMedia(dirname(resolved.path)); }
      segments = recallSegments(resolved.path) ?? null;
    }
  }
  if (!segments?.length) return { text: noTranscriptText(await ensureAudio(resolved)) };

  const lo = Number(args.from) >= 0 ? Number(args.from) : 0;
  const hi = Number(args.to) > 0 ? Number(args.to) : Infinity;
  const maxChars = Math.min(60000, Math.max(500, Number(args.maxChars) || 20000));
  const head = [
    `转写全文（${segments.length} 段，来源：${rec?.source ?? 'subtitle'}）${lo > 0 || Number.isFinite(hi) ? `，窗口 ${stamp(lo)}–${Number.isFinite(hi) ? stamp(hi) : '末尾'}` : ''}：`,
  ];
  const lines = [];
  let used = head[0].length;
  let shown = 0;
  for (const seg of segments) {
    if (seg.to < lo || seg.from > hi) continue;
    const line = `[${stamp(seg.from)}-${stamp(seg.to)}] ${seg.text}`;
    if (used + line.length > maxChars) break;
    lines.push(line);
    used += line.length;
    shown += 1;
  }
  let text = head.concat(lines).join('\n');
  const remaining = segments.filter((s) => s.to >= lo && s.from <= hi).length - shown;
  if (remaining > 0) {
    const nextFrom = segments.filter((s) => s.to >= lo && s.from <= hi)[shown]?.from ?? lo;
    text += `\n\n[已显示 ${shown} 段，还有 ${remaining} 段。继续读：再调用一次并传 from: ${Math.floor(nextFrom)}${Number.isFinite(hi) ? `, to: ${Math.ceil(hi)}` : ''}]`;
  }
  return { text };
}

async function runTranscript(args, ctx) {
  if (!args?.input || typeof args.input !== 'string') throw new UserError('input 是必填的：与 video_storyboard 用同一个本地路径或链接');
  const gaveText = typeof args.text === 'string' && args.text.trim() !== '';
  const gaveFile = typeof args.transcriptFile === 'string' && args.transcriptFile.trim() !== '';
  if (!gaveText && !gaveFile) return dumpTranscript(args, ctx);

  let parsed;
  if (gaveText) {
    try {
      parsed = parseHostTranscript(args.text);
    } catch (error) {
      throw new UserError(`text 没有解析出台词：${error.message}。请把音频转写工具的输出原样传入（形如 [0:15.2,0:22.4,0] 台词 每行一句）。`);
    }
  } else {
    try {
      parsed = await loadTranscriptFile(args.transcriptFile);
    } catch (error) {
      throw new UserError(`transcriptFile 读取失败：${error.message}`);
    }
  }
  const segments = parsed.segments
    .filter((s) => s && s.text && Number.isFinite(s.from) && Number.isFinite(s.to))
    .map((s) => ({ from: s.from, to: Math.max(s.to, s.from), text: s.text }))
    .sort((a, b) => a.from - b.from || a.to - b.to);
  if (segments.length === 0) throw new UserError('没有解析出任何带时间戳的台词行。');

  const resolved = await resolveInput(args.input, { cookies: args.cookies, sniff: true, onProgress: progressMapper(ctx) });
  await writeStoredTranscript(resolved.path, segments, { source: 'host-asr', model: parsed.format });
  rememberSegments(resolved.path, segments);

  const chars = segments.reduce((n, s) => n + s.text.length, 0);
  const head = [
    `✓ 已保存转写：${segments.length} 段，共 ${chars} 字，覆盖 ${stamp(segments[0].from)}–${stamp(segments[segments.length - 1].to)}（格式：${parsed.format}）。`,
    '之后对这条视频的 video_storyboard / video_zoom / video_locate 都会自动带上这份台词。',
  ];

  // 用"上一次分镜"的同一套格位重建索引：格位和已经出过的图一一对应
  const last = (await loadBoards())[normKey(args.input)];
  if (!last || !last.cells?.length) {
    return { text: `${head.join('\n')}\n（找不到这条视频上一次分镜的格位记录：调用 video_storyboard 即可得到带台词的索引。）` };
  }
  protectMedia(dirname(resolved.path));
  let result;
  try {
    result = await runStoryboard({
      ...last.opts, input: args.input, textOnly: true, encode: false, transcript: 'auto',
      cellMap: last.cells, fetchOptions: { ...last.opts.fetchOptions, sniff: true },
    });
  } finally {
    unprotectMedia(dirname(resolved.path));
  }
  const text = formatForDetail(result, { detail: args.detail ?? last.detail ?? 'med', cellRange: args.cellRange ?? null });
  return {
    text: `${head.join('\n')}\n\n以下是分镜索引（与之前出的分镜图同一套格位，台词已对齐；图已在上下文里，不必重新出图）：\n${text}`,
  };
}

/* ------------------------------------------------------------------ 定位 */

async function runLocate(args, ctx) {
  if (!args?.input || typeof args.input !== 'string') throw new UserError('input 是必填的：与 video_storyboard 用同一个本地路径或链接');
  if (!args?.query || typeof args.query !== 'string') throw new UserError('query 是必填的：要找的那句话');
  const max = Math.min(20, Math.max(1, Number(args.max) || 5));
  const resolved = await resolveInput(args.input, { cookies: args.cookies, sniff: true, onProgress: progressMapper(ctx) });

  let segments = null;
  if (typeof args.transcriptFile === 'string' && args.transcriptFile.trim()) {
    try {
      segments = (await loadTranscriptFile(args.transcriptFile)).segments;
    } catch (error) {
      throw new UserError(`transcriptFile 读取失败：${error.message}`);
    }
  }
  if (!segments?.length) {
    segments = (await readStoredTranscript(resolved.path))?.segments ?? recallSegments(resolved.path) ?? null;
  }
  if (!segments?.length) {
    const info = await probeVideo(resolved.path).catch(() => null);
    if (info?.hasSubtitle) {
      protectMedia(dirname(resolved.path));
      try {
        await runStoryboard({
          input: args.input, from: args.from, to: args.to, cells: 1, textOnly: true, encode: false,
          fetchOptions: { cookies: args.cookies, sniff: true },
        });
      } finally { unprotectMedia(dirname(resolved.path)); }
      segments = recallSegments(resolved.path) ?? null;
    }
  }
  if (!segments || segments.length === 0) return { text: noTranscriptText(await ensureAudio(resolved)) };

  const lo = Number(args.from) >= 0 ? Number(args.from) : 0;
  const hi = Number(args.to) > 0 ? Number(args.to) : Infinity;
  const inWindow = segments.filter((x) => x.to >= lo && x.from <= hi);
  const matches = matchSegments(inWindow, args.query, { max });
  return { text: formatMatches(args.query, matches, { total: inWindow.length }) };
}

/* ------------------------------------------------------------------ 工具清单 */

const INPUT_DESC = '本地视频的绝对路径，或视频网页链接（http/https）。链接首次使用会下载一份低清副本并缓存；yt-dlp 认不出的网页会自动做页面嗅探。';

const boardSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: INPUT_DESC },
    from: { type: 'number', description: '窗口起点（秒），默认 0。' },
    to: { type: 'number', description: '窗口终点（秒），默认到视频结尾。' },
    cells: { type: 'integer', minimum: 1, maximum: 16, description: '每张图的格数（1-16）。默认按片长和画面变化自动决定。' },
    sheets: { type: 'integer', minimum: 1, maximum: 16, description: '最多出几张图（1-16）。默认自动：长视频约每 5 分钟一张。' },
    pick: { type: 'string', enum: ['sharp', 'mid', 'thumb'], description: '格内取帧方式。默认 sharp（取最清晰的一帧，避开转场糊帧）。' },
    burn: { type: 'string', enum: ['index', 'none'], description: '格子左上角是否烧入格号。默认 index，便于引用"第几格"。' },
    minGap: { type: 'number', description: '相邻两格的最小间隔（秒），默认 1.2。' },
    adaptive: { type: 'boolean', description: '默认 true：按镜头密度分配格位（快剪处格子更多）。' },
    transcript: { type: 'string', enum: ['auto', 'off'], description: '默认 auto：有字幕轨就用；off 完全跳过台词。' },
    transcriptFile: { type: 'string', description: '已有字幕 / 转写文件的路径（SRT / VTT / JSON）。传了就不再找字幕轨。' },
    scanHeight: { type: 'integer', minimum: 120, maximum: 2160, description: '链接来源下载副本的清晰度上限，默认 360。' },
    cookies: { type: 'string', description: 'Netscape 格式 cookies.txt 的路径（需登录才给高清 / 字幕的站点才需要）。' },
    allowAnonymous: { type: 'boolean', description: '确认这次就是匿名访问，不必提示"清晰度不保证"。' },
    detail: { type: 'string', enum: ['low', 'med', 'high'], description: '每格给多少字的台词：low=60，med=120（默认），high=400（可引用原话）。' },
    cellRange: {
      type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2,
      description: '只渲染 [起始格, 结束格] 这一段的索引，配合 textOnly 分页读长片的台词。',
    },
    textOnly: { type: 'boolean', description: '只返回文本索引、不出图（复用扫描缓存，几乎瞬时）。' },
    sourceHash: { type: 'boolean', description: '是否同时计算源文件 SHA-256 写入清单（要整读一遍文件，默认关）。' },
  },
  required: ['input'],
  additionalProperties: false,
};

const zoomSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: INPUT_DESC + ' 与 video_storyboard 用同一个 input。' },
    cellId: { type: 'integer', minimum: 1, description: '按上一次分镜的格号细看（例如 3 = 图上标着 3 的那格），自动换算成时间窗。' },
    from: { type: 'number', description: '窗口起点（秒）。不传 cellId 时必填。' },
    to: { type: 'number', description: '窗口终点（秒）。不传 cellId 时必填。' },
    cells: { type: 'integer', minimum: 1, maximum: 9, description: '这次出几格，1-9，默认 6。格越少每格越大。' },
    pick: { type: 'string', enum: ['sharp', 'mid', 'thumb'], description: '格内取帧方式，默认 sharp。' },
    burn: { type: 'string', enum: ['index', 'none'], description: '是否烧入格号，默认 index。' },
    transcript: { type: 'string', enum: ['auto', 'off'], description: '是否带上这个窗口的台词，默认 auto。' },
    detail: { type: 'string', enum: ['low', 'med', 'high'], description: '每格给多少字的台词：low=60，med=120（默认），high=400。' },
    minGap: { type: 'number', description: '相邻两格的最小间隔（秒），默认 1.2；快剪片段可降到 0.3-0.5。' },
    zoomHeight: { type: 'integer', minimum: 120, maximum: 2160, description: '远程取原始流的最大清晰度，默认 1080。' },
    scanHeight: { type: 'integer', minimum: 120, maximum: 2160, description: '需要下载副本时的清晰度上限，默认 360。' },
    cookies: { type: 'string', description: 'Netscape 格式 cookies.txt 的路径。' },
    allowAnonymous: { type: 'boolean', description: '确认这次就是匿名访问。' },
  },
  required: ['input'],
  additionalProperties: false,
};

const probeSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: INPUT_DESC },
    cookies: { type: 'string', description: 'Netscape 格式 cookies.txt 的路径。' },
    allowAnonymous: { type: 'boolean', description: '确认这次就是匿名访问，不必提示"清晰度不保证"。' },
  },
  required: ['input'],
  additionalProperties: false,
};

const transcriptSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: INPUT_DESC + ' 与 video_storyboard 用同一个 input。' },
    text: { type: 'string', description: '音频转写工具返回的文本，原样粘贴（每行形如 "[起,止,说话人] 台词"）；也接受 SRT / VTT / JSON。传了就保存并重建带台词的索引。' },
    transcriptFile: { type: 'string', description: '已有字幕 / 转写文件的路径（SRT / VTT / JSON）。与 text 二选一。' },
    from: { type: 'number', description: '只回填 / 读回这个时间窗（秒）。' },
    to: { type: 'number', description: '时间窗终点（秒）。' },
    maxChars: { type: 'integer', minimum: 500, maximum: 60000, description: '读回全文时最多返回多少字符，默认 20000。' },
    detail: { type: 'string', enum: ['low', 'med', 'high'], description: '重建索引时每格给多少字的台词，默认沿用上次分镜的档位。' },
    cellRange: { type: 'array', items: { type: 'integer' }, minItems: 2, maxItems: 2, description: '重建索引时只渲染 [起始格, 结束格]。' },
    cookies: { type: 'string', description: 'Netscape 格式 cookies.txt 的路径。' },
  },
  required: ['input'],
  additionalProperties: false,
};

const locateSchema = {
  type: 'object',
  properties: {
    input: { type: 'string', description: INPUT_DESC + ' 与 video_storyboard 用同一个 input。' },
    query: { type: 'string', description: '要找的那句话（中英文都行，标点和空格会被忽略；整句比单字准）。' },
    from: { type: 'number', description: '只在这个时间点之后找（秒）。' },
    to: { type: 'number', description: '只在这个时间点之前找（秒）。' },
    max: { type: 'integer', minimum: 1, maximum: 20, description: '最多返回几条匹配，默认 5。' },
    transcriptFile: { type: 'string', description: '已有字幕 / 转写文件的路径（SRT / VTT / JSON）。' },
    cookies: { type: 'string', description: 'Netscape 格式 cookies.txt 的路径。' },
  },
  required: ['input', 'query'],
  additionalProperties: false,
};

const ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

export const TOOLS = [
  {
    name: 'video_probe',
    title: '视频信息探测',
    description: '只读元数据、不下载：标题、时长、分辨率、音轨 / 字幕、可用清晰度，以及"该怎么读"的建议。不知道视频多长时先调它。',
    inputSchema: probeSchema,
    annotations: ANNOTATIONS,
    softMs: 35000,
    run: runProbe,
  },
  {
    name: 'video_storyboard',
    title: '分镜概览',
    description: '把一条视频变成一张带编号的分镜图 + 文本索引（每格 = 时间段 + 这段台词），让你自己"看"视频，而不是听别人转述。'
      + '短视频整片 video_storyboard({ input })；长视频按段读 video_storyboard({ input, from, to })。'
      + '长视频返回"准备中"时，用**完全相同**的参数再调一次即可取到结果（不会重新下载）。',
    inputSchema: boardSchema,
    annotations: ANNOTATIONS,
    softMs: CONFIG.softDeadlineMs,
    run: (args, ctx) => runBoard(args, 'board', ctx),
  },
  {
    name: 'video_zoom',
    title: '高清细看',
    description: '对某一格或某一时间段高清重看：一张图、格少而大，能看清字幕、人脸、屏幕上的字。'
      + '在 video_storyboard 之后用：video_zoom({ input, cellId: 3 }) 或 video_zoom({ input, from: 75, to: 90 })。窗口尽量短（几秒到一分钟）。',
    inputSchema: zoomSchema,
    annotations: ANNOTATIONS,
    softMs: CONFIG.softDeadlineMs,
    run: (args, ctx) => runBoard(args, 'zoom', ctx),
  },
  {
    name: 'video_transcript',
    title: '转写回填',
    description: '把转写结果回填到分镜上。当 video_storyboard 返回 "transcript: NOT attempted yet" 时：先用音频转写工具识别它给出的音频文件，'
      + '再把返回的文本**原样**传给本工具的 text，台词就会对齐到每一格并长期保存（之后 storyboard / zoom / locate 自动带上）。'
      + '不传 text 时：读回已有转写在 from/to 窗口内的全文。',
    inputSchema: transcriptSchema,
    annotations: ANNOTATIONS,
    softMs: 30000,
    run: runTranscript,
  },
  {
    name: 'video_locate',
    title: '台词定位',
    description: '纯文本定位：某句话在第几秒（需要已有转写或字幕）。返回带时间戳的匹配行，再把时间窗交给 video_zoom 看画面。',
    inputSchema: locateSchema,
    annotations: ANNOTATIONS,
    softMs: 30000,
    run: runLocate,
  },
];
