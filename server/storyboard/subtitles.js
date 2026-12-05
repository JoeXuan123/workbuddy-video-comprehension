/**
 * subtitles.js — 直接从站点拿字幕轨（站点的 CC 字幕），不去猜、也不本地转写。
 *
 * 移植自 dsh-video-storyboard（MIT, SAOS-3624），去掉了 DSH 专用的"从浏览器读 cookies 自愈"。
 *
 * 为什么需要：B 站这类站点的字幕是**单独的轨道**，下载下来的视频文件里通常没有，
 * 于是"读容器内嵌字幕"永远是空。字幕轨是作者 / 平台给的准确文本，比转写准，还带准确时间码。
 *
 * 坑：有的站点字幕**要登录**。没登录时 yt-dlp 只给弹幕，并明确警告
 * "Subtitles are only available when logged in"。所以要把"没有字幕"和"有字幕但要登录"分开。
 *
 * 省时间：yt-dlp 解析（-J）时已经报过有哪些语言的字幕（noteSubtitleInfo），
 * 一个可用语言都没有时就不再白跑一次 yt-dlp。
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { discoverYtdlp, loadVideoConfig } from './ytdlp.js';
import { parseSrt } from './transcript-file.js';

/** 优先中文字幕，其次英文 */
const LANGS = ['zh-Hans', 'zh-CN', 'zh', 'ai-zh', 'en', 'en-US'];

const run = (bin, args, opts) => new Promise((resolve) => {
  execFile(bin, args, opts, (err, stdout, stderr) => resolve({
    ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), err,
  }));
});

/** 没显式给 cookies 时，用插件 config.json 里配置的 */
async function configuredCookies() {
  const cfg = await loadVideoConfig().catch(() => ({}));
  return typeof cfg?.cookies === 'string' && existsSync(cfg.cookies) ? cfg.cookies : null;
}

/* ------------------------------------------------------------------ 解析阶段顺手记下的字幕语言 */

const available = new Map();

/** fetch.js 在跑 `-J` 时调用：记下这条链接"有哪些语言的字幕轨"。 */
export function noteSubtitleInfo(url, info) {
  try {
    const langs = new Set([...Object.keys(info?.subtitles ?? {}), ...Object.keys(info?.automatic_captions ?? {})]);
    if (langs.size > 0) available.set(url, langs);
  } catch { /* 记不下来就当不知道 */ }
}

const wanted = (langs) => [...langs].some((l) => LANGS.some((w) => l === w || l.startsWith(`${w}-`)));

/** 同一支视频只试一次：失败（尤其 needs-login）就别每次调用都白等几秒 */
const memo = new Map();

/**
 * @returns {Promise<{ok:true, segments:Array, lang:string, file:string}
 *   | {ok:false, reason:'no-ytdlp'|'needs-login'|'no-subs'|'not-offered'|'failed', detail?:string}>}
 */
export async function fetchRemoteSubtitles({
  url, cookies = null, timeoutMs = 90_000, langs = LANGS,
} = {}) {
  if (!url) return { ok: false, reason: 'failed', detail: 'no url' };
  const jar = cookies ?? await configuredCookies();
  const key = `${url}|${jar ? 'ck' : 'anon'}`;
  if (memo.has(key)) return memo.get(key);

  const known = available.get(url);
  if (known && !wanted(known)) return { ok: false, reason: 'not-offered' };

  const result = await fetchOnce({ url, cookies: jar, timeoutMs, langs });

  // "要登录"不要进缓存：用户可能下一秒就去登录了，缓存住会让他以为没生效
  if (result.ok || result.reason !== 'needs-login') memo.set(key, result);
  return result;
}

async function fetchOnce({ url, cookies, timeoutMs, langs }) {
  let tool;
  try {
    tool = await discoverYtdlp({});
  } catch {
    return { ok: false, reason: 'no-ytdlp' };
  }

  const dir = await mkdtemp(join(tmpdir(), 'video-subs-'));
  try {
    const args = [
      '--skip-download', '--write-subs', '--write-auto-subs',
      '--sub-format', 'srt', '--sub-langs', langs.join(','),
      '--convert-subs', 'srt', '--ignore-errors', '--no-warnings', '--no-playlist',
      '-o', join(dir, '%(id)s.%(ext)s'),
      ...(cookies && existsSync(cookies) ? ['--cookies', cookies] : []),
      url,
    ];
    const { stdout, stderr } = await run(tool.bin, [...(tool.prefix ?? []), ...args],
      { timeout: timeoutMs, maxBuffer: 8 << 20, windowsHide: true });

    const combined = `${stdout}\n${stderr}`;
    // 有字幕但要登录：这是最容易被误判成"没有字幕"的一种
    if (/subtitles are only available when logged in/i.test(combined)) {
      return { ok: false, reason: 'needs-login' };
    }

    const files = (await readdir(dir)).filter((f) => f.endsWith('.srt'));
    if (files.length === 0) return { ok: false, reason: 'no-subs' };

    // 多个语言时按 LANGS 顺序优先
    const rank = (f) => {
      const i = langs.findIndex((l) => f.includes(`.${l}.`));
      return i === -1 ? langs.length : i;
    };
    files.sort((a, b) => rank(a) - rank(b));
    const file = join(dir, files[0]);
    const segments = parseSrt(await readFile(file, 'utf8'));
    if (segments.length === 0) return { ok: false, reason: 'no-subs' };
    return { ok: true, segments, lang: files[0].split('.').slice(-2)[0], file };
  } catch (e) {
    return { ok: false, reason: 'failed', detail: String(e?.message ?? e).slice(0, 120) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
