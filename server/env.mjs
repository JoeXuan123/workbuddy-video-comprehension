/**
 * env.mjs — 进程级环境：把所有落盘位置收进插件数据目录。
 *
 * 必须最先导入：storyboard/*.js（移植自 dsh-video-storyboard）在**模块加载时**就读环境变量
 * 解析 ffmpeg 位置和缓存目录，所以要在它们之前把 VIDEO_* 变量设好。
 *
 * 数据目录优先级：mcp.json 注入的 VIDEO_DATA_DIR（即 ${PLUGIN_DATA}）> 环境变量 VIDEO_DATA_DIR
 * > ~/.video-comprehension（脱离 WorkBuddy 用 CLI 调试时用）。
 *
 * 可选配置：<数据目录>/config.json，字段见 DEFAULTS。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DEFAULTS = Object.freeze({
  /** Netscape 格式 cookies.txt 的路径：只在要看"需登录才给高清/字幕"的站点时才需要 */
  cookies: '',
  /** 显式指定可执行文件位置；留空则自动查找（PATH / winget 目录） */
  ytdlpPath: '',
  ffmpegPath: '',
  ffprobePath: '',
  /** 浏览器嗅探用的浏览器（Edge / Chrome）；留空则自动查找 */
  browserPath: '',
  /** yt-dlp 认不出网页时，是否启用页面嗅探 */
  sniff: true,
  /** 下载的视频副本总共最多占多少 MB（超了按最久未用删除） */
  mediaMaxMb: 4096,
  /** 单次工具调用最多等多久（毫秒）；超过就先回"准备中"，任务在后台继续 */
  softDeadlineMs: 40000,
  /** 一次结果里最多内联多少张分镜图；多出的只给文件路径 */
  maxInlineImages: 8,
  defaultScanHeight: 360,
  defaultZoomHeight: 1080,
});

const dataDir = process.env.VIDEO_DATA_DIR
  || process.env.PLUGIN_DATA
  || join(homedir(), '.video-comprehension');

export const DATA_DIR = dataDir;
export const OUT_DIR = join(dataDir, 'out');
export const TMP_DIR = join(dataDir, 'tmp');
export const CONFIG_PATH = join(dataDir, 'config.json');

function readConfig() {
  if (!existsSync(CONFIG_PATH)) return {};
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (error) {
    console.error(`[video] config.json 解析失败，按默认配置运行：${error.message}`);
    return {};
  }
}

export const CONFIG = { ...DEFAULTS, ...readConfig() };

for (const dir of [dataDir, OUT_DIR, TMP_DIR]) mkdirSync(dir, { recursive: true });

process.env.VIDEO_DATA_DIR = dataDir;
process.env.VIDEO_CACHE_DIR = join(dataDir, 'cache');
process.env.VIDEO_MEDIA_DIR = join(dataDir, 'media');
if (Number(CONFIG.mediaMaxMb) > 0) {
  process.env.VIDEO_MEDIA_MAX_MB = String(CONFIG.mediaMaxMb);
  if (!process.env.VIDEO_STORAGE_MAX_MB) {
    process.env.VIDEO_STORAGE_MAX_MB = String(Math.floor(Number(CONFIG.mediaMaxMb)) + 1024);
  }
}
if (Number(CONFIG.defaultScanHeight) > 0) process.env.VIDEO_SCAN_HEIGHT = String(CONFIG.defaultScanHeight);
if (Number(CONFIG.defaultZoomHeight) > 0) process.env.VIDEO_ZOOM_HEIGHT = String(CONFIG.defaultZoomHeight);
for (const [key, envName] of [
  ['cookies', 'VIDEO_COOKIES'], ['ytdlpPath', 'VIDEO_YTDLP_PATH'], ['ffmpegPath', 'VIDEO_FFMPEG_PATH'],
  ['ffprobePath', 'VIDEO_FFPROBE_PATH'], ['browserPath', 'VIDEO_BROWSER_PATH'],
]) {
  if (CONFIG[key] && !process.env[envName]) process.env[envName] = CONFIG[key];
}
