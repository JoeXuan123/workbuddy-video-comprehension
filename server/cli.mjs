#!/usr/bin/env node
/**
 * cli.mjs — 调试 / 自检用的命令行（与 MCP 服务共用同一套实现）。
 *
 *   node server/cli.mjs sniff <url> [--browser]        只看页面嗅探的结果，不下载
 *   node server/cli.mjs call  <tool> '<json 参数>'       直接跑一个工具（不限时）：文本打印，图片落盘
 *   node server/cli.mjs call  <tool> @args.json         参数放在文件里（转写回填这种长文本用）
 *   node server/cli.mjs mcp                             等同于 index.mjs
 */

import { readFile } from 'node:fs/promises';

const [cmd, a1, ...rest] = process.argv.slice(2);

async function readArgs(raw) {
  if (!raw) return {};
  const text = raw.startsWith('@') ? await readFile(raw.slice(1), 'utf8') : raw;
  return JSON.parse(text);
}

function ctx() {
  let lastAt = 0;
  let lastText = '';
  return {
    // 进度最多 3 秒打一行（stderr），免得刷屏
    update: (message) => {
      const now = Date.now();
      if (now - lastAt < 3000 || message === lastText) return;
      lastAt = now;
      lastText = message;
      process.stderr.write(`  … ${message}\n`);
    },
    jobId: `cli-${Date.now().toString(36)}`,
  };
}

if (cmd === 'mcp' || !cmd) {
  await import('./index.mjs');
} else if (cmd === 'sniff') {
  const { staticSniff, browserSniff, probeCandidates, pickVariants } = await import('./sniff.mjs');
  const { DEFAULT_FFPROBE } = await import('./storyboard/binaries.js');
  const forceBrowser = rest.includes('--browser');
  const found = forceBrowser ? await browserSniff(a1, { onProgress: (m) => process.stderr.write(`\r  … ${m}`.slice(0, 96)) })
    : await staticSniff(a1);
  process.stderr.write('\n');
  if (!found.ok) {
    console.log(JSON.stringify(found, null, 2));
    process.exit(2);
  }
  const probed = await probeCandidates(found.candidates, { ffprobe: DEFAULT_FFPROBE });
  console.log(JSON.stringify({ via: found.via, pageTitle: found.pageTitle, drm: found.drm, variants: pickVariants(probed), candidates: probed }, null, 2));
} else if (cmd === 'call') {
  const { TOOLS } = await import('./tools.mjs');
  const tool = TOOLS.find((t) => t.name === a1 || t.name === `video_${a1}`);
  if (!tool) {
    console.error(`未知的工具：${a1}。可用：${TOOLS.map((t) => t.name).join(', ')}`);
    process.exit(2);
  }
  const args = await readArgs(rest[0]);
  const started = Date.now();
  const value = await tool.run(args, ctx());
  process.stderr.write(`  完成，用时 ${((Date.now() - started) / 1000).toFixed(1)} 秒\n\n`);
  console.log(value.text);
} else if (cmd === 'tools') {
  const { TOOLS } = await import('./tools.mjs');
  for (const tool of TOOLS) console.log(`${tool.name} — ${tool.description}\n  ${JSON.stringify(tool.inputSchema)}\n`);
} else {
  console.error(`未知的命令：${cmd}`);
  process.exit(2);
}
