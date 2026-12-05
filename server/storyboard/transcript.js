/**
 * transcript.js — 台词层（WorkBuddy 版）。
 *
 * 台词来源的优先级（对齐 / 清洗函数移植自 dsh-video-storyboard 的 asr.js，MIT, SAOS-3624）：
 *   1. 视频自带字幕轨（站点字幕 / 容器内嵌）→ 直接抽，零成本、最准
 *   2. 之前用 video_transcript 回填过的转写（宿主转写工具的结果，存在 transcript.json）
 *   3. 都没有 → 抽出整条音频交给调用方：由 WorkBuddy 自带的音频转写工具识别，
 *      结果再经 video_transcript 回填。原实现在这一步调本机 / 云端 ASR；这里不装任何模型。
 *
 * 任何一步失败都**绝不让分镜失败**。台词只是增量信息。
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

import { DEFAULT_FFMPEG } from './probe.js';
import { cacheDir } from './cache.js';
import { fileExists, mediaDir } from './media-store.js';
import { loadVideoConfig } from './ytdlp.js';
import { parseTranscript, parseSrt } from './transcript-file.js';

const run = promisify(execFile);
export { parseSrt };

/** 从容器里抽字幕轨（有就直接用，比转写准且免费） */
export async function extractSubtitleTrack({ input, ffmpegPath = DEFAULT_FFMPEG, timeoutMs = 60_000 } = {}) {
  try {
    const { stdout } = await run(ffmpegPath, [
      '-hide_banner', '-v', 'error', '-nostdin', '-i', input,
      '-map', '0:s:0', '-f', 'srt', '-',
    ], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs, windowsHide: true });
    const segments = parseSrt(stdout);
    return segments.length > 0 ? segments : null;
  } catch {
    return null;                                  // 没有字幕轨就是常态，不算错误
  }
}

/** `10:09.4` —— 内联时间戳用，比 `00:10:09.40` 省一半字符 */
export function shortStamp(seconds) {
  const t = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/** 相邻两句之间出现这么长的静默，就认为格内存在一个"断点"，值得标出来 */
export const CELL_BREAK_GAP = 1.0;

/**
 * 把台词贴到格子上。
 *
 * **不是简单 join。** 一格常常跨两三句，而 `join(' ')` 抹掉了每句自己的起点 ——
 * 模型只能拿 `cell.from` 当整段的锚点，结果整段被提前几十秒。
 * 只在**真有断点**的地方插内联时间戳（相邻句间隔 ≥ CELL_BREAK_GAP）。
 */
export function alignCells(cells, segments) {
  return cells.map((cell) => {
    const hits = segments.filter((s) => s.to > cell.from && s.from < cell.to);
    const parts = [];
    for (let i = 0; i < hits.length; i += 1) {
      if (i > 0 && hits[i].from - hits[i - 1].to >= CELL_BREAK_GAP) {
        parts.push(`[${shortStamp(hits[i].from)}]`);
      }
      parts.push(hits[i].text);
    }
    const text = parts.join(' ').trim();
    const dur = Math.max(0.1, cell.to - cell.from);
    return {
      text,
      chars: text.length,
      charsPerSec: +(text.length / dur).toFixed(2),
      segments: hits.length,
      lines: hits.map((s) => ({
        from: +Number(s.from).toFixed(2),
        to: +Number(s.to).toFixed(2),
        text: s.text,
      })),
      broken: hits.length > 1 && hits.some((s, i) => i > 0 && s.from - hits[i - 1].to >= CELL_BREAK_GAP),
    };
  });
}

/**
 * 过滤"疑似音乐段幻觉"：长时段 + 极低字/秒几乎必然是音乐 / 噪声被"翻译"成了字。
 * 丢掉的段不贴到格子，但会报出来 —— 过滤不能变成静默丢数据。
 */
export function filterSuspectSegments(segments, { minDur = 8, minCharsPerSec = 0.8 } = {}) {
  const kept = [];
  const dropped = [];
  for (const seg of segments ?? []) {
    const dur = Math.max(0.1, seg.to - seg.from);
    const text = String(seg.text ?? '').trim();
    const meaningful = text.replace(/[\s\p{P}\p{S}]/gu, '').length;
    if (meaningful === 0) {
      dropped.push({ ...seg, reason: 'punctuation-only', charsPerSec: 0 });
      continue;
    }
    const cps = meaningful / dur;
    if (dur > minDur && cps < minCharsPerSec) {
      dropped.push({ ...seg, reason: 'music-like', charsPerSec: +cps.toFixed(2) });
      continue;
    }
    kept.push(seg);
  }
  return { kept, dropped };
}

/**
 * 术语校正表：确定性替换，并把替换次数报出来（不静默改写原文）。
 * 长词优先匹配，避免 `像散` 被 `像` 抢先替换掉。
 */
export function applyTermMap(segments, terms) {
  const entries = Object.entries(terms ?? {})
    .filter(([from, to]) => typeof from === 'string' && from && typeof to === 'string');
  if (entries.length === 0) return { segments: segments ?? [], replaced: 0, touched: 0 };

  const map = new Map(entries);
  const pattern = entries
    .map(([from]) => from)
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const re = new RegExp(pattern, 'g');

  let replaced = 0;
  let touched = 0;
  const out = (segments ?? []).map((seg) => {
    const text = String(seg.text ?? '');
    let hit = false;
    const next = text.replace(re, (m) => {
      replaced += 1;
      hit = true;
      return map.get(m) ?? m;
    });
    if (!hit) return seg;
    touched += 1;
    return { ...seg, text: next };
  });
  return { segments: out, replaced, touched };
}

/** 术语校正表：config.json 的 "terms"（错写 → 正确写法） */
export async function termMap() {
  const cfg = await loadVideoConfig().catch(() => ({}));
  return cfg && typeof cfg.terms === 'object' && cfg.terms ? cfg.terms : null;
}

/** 语音密度曲线：每秒字数，按 bin 采样 */
export function speechCurve(segments, { duration, bin = 0.1 }) {
  const bins = Math.max(1, Math.ceil(duration / bin));
  const out = new Float64Array(bins);
  if (!segments?.length) return { bins, curve: out, mean: 0 };
  for (const s of segments) {
    const a = Math.max(0, Math.floor(s.from / bin));
    const b = Math.min(bins, Math.ceil(s.to / bin));
    const len = Math.max(1, b - a);
    const per = s.text.length / len;
    for (let i = a; i < b; i += 1) out[i] += per;
  }
  const mean = out.reduce((x, y) => x + y, 0) / bins;
  return { bins, curve: out, mean };
}

/* ------------------------------------------------------------------ 宿主转写工具的回填 */

/**
 * 宿主音频转写工具的输出行形如：`[0:15.200,0:22.400,0]  台词`（起,止,说话人）。
 * 这里也兼容 `[h:mm:ss.m,h:mm:ss.m]`；整体不是这种格式时退回 SRT / VTT / JSON 解析。
 * @returns {{segments:{from:number,to:number,text:string,speaker?:string}[], format:string}}
 */
const LINE_RE = /^\s*\[\s*(\d+):(\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?\s*,\s*(\d+):(\d+(?:\.\d+)?)(?::(\d+(?:\.\d+)?))?\s*(?:,\s*([^\]]*))?\]\s*(.*)$/;

const clock = (a, b, c) => (c !== undefined
  ? Number(a) * 3600 + Number(b) * 60 + Number(c)
  : Number(a) * 60 + Number(b));

export function parseHostTranscript(raw) {
  const src = String(raw ?? '').replace(/^\uFEFF/, '');
  const segments = [];
  for (const line of src.split(/\r?\n/)) {
    const m = LINE_RE.exec(line);
    if (!m) continue;
    const from = clock(m[1], m[2], m[3]);
    const to = clock(m[4], m[5], m[6]);
    const text = String(m[8] ?? '').trim();
    const speaker = m[7] ? m[7].trim() : '';
    if (!Number.isFinite(from) || !Number.isFinite(to) || !text) continue;
    segments.push({ from: +from.toFixed(3), to: +Math.max(to, from).toFixed(3), text, ...(speaker ? { speaker } : {}) });
  }
  if (segments.length > 0) {
    segments.sort((a, b) => a.from - b.from || a.to - b.to);
    return { segments, format: 'host-lines' };
  }
  const { segments: alt, format } = parseTranscript(src);   // 认不出来会抛出带原因的错误
  return { segments: alt, format };
}

const norm = (p) => String(p ?? '').replace(/\\/g, '/').toLowerCase();

/** 转写存在哪：下载的媒体 → 和视频同目录；本地文件 → 缓存目录（按 路径+大小+修改时间） */
async function storedPath(inputPath) {
  const media = norm(mediaDir()).replace(/\/+$/, '');
  if (norm(inputPath).startsWith(`${media}/`)) return join(dirname(inputPath), 'transcript.json');
  let key = createHash('sha1').update(norm(inputPath)).digest('hex').slice(0, 20);
  try {
    const st = await stat(inputPath);
    key = createHash('sha1').update(`${norm(inputPath)}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 20);
  } catch { /* 文件不可读就只按路径 */ }
  return join(cacheDir(), 'transcripts', `${key}.json`);
}

/** 之前回填过的转写；没有就 null */
export async function readStoredTranscript(inputPath) {
  try {
    const rec = JSON.parse(await readFile(await storedPath(inputPath), 'utf8'));
    return Array.isArray(rec?.segments) && rec.segments.length > 0 ? rec : null;
  } catch {
    return null;
  }
}

export async function writeStoredTranscript(inputPath, segments, meta = {}) {
  const path = await storedPath(inputPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({
    v: 1, at: Date.now(), source: meta.source ?? 'host-asr', model: meta.model ?? null, segments,
  }), 'utf8');
  return path;
}

/**
 * 把整条音频抽成一个文件（供宿主的音频转写工具识别）。
 * 短视频且音轨是 AAC → 直接 copy（瞬间完成）；太长的压成 16k 单声道，上传更小。
 * 同一个文件只抽一次。失败返回 null，不影响分镜。
 */
export async function ensureAudioFile({ input, ffmpegPath = DEFAULT_FFMPEG, duration, audioCodec } = {}) {
  let part = null;
  try {
    const st = await stat(input);
    const key = createHash('sha1').update(`${norm(input)}|${st.size}|${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 20);
    const inMedia = norm(input).startsWith(`${norm(mediaDir()).replace(/\/+$/, '')}/`);
    const dir = inMedia ? dirname(input) : join(cacheDir(), 'audio');
    await mkdir(dir, { recursive: true });
    const dest = join(dir, `audio-${key}.m4a`);
    if (await fileExists(dest)) return dest;
    // 临时文件必须保留 .m4a 后缀：ffmpeg 靠扩展名选封装格式
    part = `${dest.slice(0, -4)}.part.m4a`;
    const copy = (audioCodec ?? 'aac') === 'aac' && !(duration > 90 * 60);
    const args = [ffmpegPath, '-hide_banner', '-v', 'error', '-nostdin', '-y', '-i', input, '-vn', '-dn', '-sn',
      ...(copy ? ['-c:a', 'copy'] : ['-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '48k']),
      '-movflags', '+faststart', part];
    await run(args[0], args.slice(1), { timeoutMs: 20 * 60_000, maxBuffer: 16 << 20, windowsHide: true });
    await rename(part, dest);
    return dest;
  } catch {
    return null;
  } finally {
    if (part) await rm(part, { force: true }).catch(() => {});
  }
}
