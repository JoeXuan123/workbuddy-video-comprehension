/**
 * binaries.js — 定位 ffmpeg / ffprobe。
 *
 * 移植自 dsh-video-storyboard（MIT, SAOS-3624）；查找顺序改为 WorkBuddy 插件的约定：
 *  1. 显式环境变量：VIDEO_FFMPEG_PATH / FFMPEG_PATH，或 VIDEO_FFMPEG_DIR（ffprobe 同理）
 *     （插件入口会用 config.json 里的 ffmpegPath / ffprobePath 设好它们）
 *  2. Windows 上 winget 安装的便携包：%LOCALAPPDATA%\Microsoft\WinGet\Packages\*ffmpeg*\…\bin
 *  3. 都没有 → 保留裸命令名，交给 PATH；再找不到就把"找过哪里"原样报出来。
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const exeSuffix = (platform) => (platform === 'win32' ? '.exe' : '');

/**
 * @param {'ffmpeg'|'ffprobe'} name
 * @param {{env?:NodeJS.ProcessEnv, platform?:NodeJS.Platform}} [opts]
 * @returns {Array<{path:string, source:string, explicit:boolean}>}
 */
export function mediaCandidates(name, { env = process.env, platform = process.platform } = {}) {
  const upper = name.toUpperCase();
  const fileName = name + exeSuffix(platform);
  const seen = new Set();
  const out = [];

  const add = (path, source, explicit = false) => {
    if (typeof path !== 'string' || path === '' || seen.has(path)) return;
    seen.add(path);
    out.push({ path, source, explicit });
  };

  // 显式覆盖：即使文件暂时不存在也尊重调用方，便于报出它自己配错的路径。
  add(env[`VIDEO_${upper}_PATH`], `env VIDEO_${upper}_PATH`, true);
  add(env[`${upper}_PATH`], `env ${upper}_PATH`, true);
  const dir = env[`VIDEO_${upper}_DIR`] || env[`${upper}_DIR`];
  if (typeof dir === 'string' && dir !== '') add(join(dir, fileName), `env ${upper}_DIR`);

  if (platform === 'win32' && env.LOCALAPPDATA) {
    const root = join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    let pkgs = [];
    try {
      pkgs = readdirSync(root).filter((pkg) => /ffmpeg/i.test(pkg));
    } catch { /* 没装过 winget 包 */ }
    for (const pkg of pkgs) {
      const base = join(root, pkg);
      let versions = [];
      try {
        versions = readdirSync(base).slice(0, 5);
      } catch { continue; }
      for (const version of versions) {
        add(join(base, version, 'bin', fileName), 'winget');
        add(join(base, version, fileName), 'winget');
      }
    }
  }
  return out;
}

/** 返回实际存在的第一个候选；没有则返回 null。 */
export function resolveMediaBinary(name, opts = {}) {
  for (const candidate of mediaCandidates(name, opts)) {
    if (candidate.explicit || existsSync(candidate.path)) return candidate.path;
  }
  return null;
}

/** 给错误信息用的"我试过哪些路径"，不包含任何密钥。 */
export function describeMediaSearch(name, opts = {}) {
  const candidates = mediaCandidates(name, opts);
  if (candidates.length === 0) return `no search paths for ${name}`;
  return `${name} not found; tried: ${candidates.map((c) => `${c.path} [${c.source}]`).join(', ')}; then PATH`;
}

export const DEFAULT_FFMPEG = resolveMediaBinary('ffmpeg') || 'ffmpeg';
export const DEFAULT_FFPROBE = resolveMediaBinary('ffprobe') || 'ffprobe';
