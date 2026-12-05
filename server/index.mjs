#!/usr/bin/env node
/**
 * index.mjs — MCP stdio 服务入口。
 *
 * 零依赖：只用 Node 自带能力实现 JSON-RPC 2.0 的换行分帧（stdio 传输）。
 * 由 WorkBuddy 以 `node ${PLUGIN_ROOT}/server/index.mjs` 启动。
 * 注意：stdout 只能写协议消息，任何日志都走 stderr。
 */

import { CONFIG } from './env.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

const VERSION = '1.0.0';
const KNOWN_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const DEBUG = Boolean(process.env.VIDEO_DEBUG);

const INSTRUCTIONS = [
  '看视频：拿到视频链接或本地视频时按这个顺序——',
  '① 不知道多长先 video_probe（不下载，几秒）；',
  '② video_storyboard 出分镜图 + 索引（长视频会先回"准备中"，用完全相同的参数再调一次即可取到结果）；',
  '③ 返回里出现 "transcript: NOT attempted yet" 时：用音频转写工具识别它给出的音频文件，再把返回的文本原样传给 video_transcript；',
  '④ 需要看清某格的字 / 画面用 video_zoom；找某句话在第几秒用 video_locate。',
  '回答时引用格号和时间点；看不清、没听到的内容不要猜。',
].join('\n');

class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const stableStringify = (value) => {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
};

export async function start() {
  const [{ TOOLS }, { createJobs }] = await Promise.all([import('./tools.mjs'), import('./jobs.mjs')]);
  const jobs = createJobs();

  // stdout 写入串行化：大消息（内联图片）不能和下一条交错
  let chain = Promise.resolve();
  const send = (message) => {
    chain = chain.then(() => new Promise((resolve) => {
      process.stdout.write(`${JSON.stringify(message)}\n`, resolve);
    }));
  };

  const errorText = (error) => String(error?.message ?? error).slice(0, 4000);

  async function toResult(value) {
    const content = [];
    for (const image of (value.images ?? []).slice(0, CONFIG.maxInlineImages)) {
      content.push({ type: 'image', data: (await readFile(image.path)).toString('base64'), mimeType: 'image/png' });
    }
    content.push({ type: 'text', text: value.text });
    return { content };
  }

  function preparingText(job, toolName) {
    const sec = Math.round((Date.now() - job.at) / 1000);
    return [
      `⏳ 还在准备中（已运行 ${sec} 秒）：${job.message}`,
      '这条视频较大或较长，任务在**后台继续**，不会重新开始。',
      `请用**完全相同的参数**再调用一次 ${toolName} 来取结果（每次调用最多等待约 `
        + `${Math.round((CONFIG.softDeadlineMs || 40000) / 1000)} 秒，一般需要再调 1 到几次）。`,
    ].join('\n');
  }

  async function call(params) {
    const name = params?.name;
    const tool = TOOLS.find((t) => t.name === name);
    if (!tool) throw new RpcError(-32602, `unknown tool: ${name}`);
    const args = params?.arguments ?? {};
    if (typeof args !== 'object' || Array.isArray(args)) throw new RpcError(-32602, 'arguments must be an object');

    // 同一组参数 = 同一个后台任务：软期限内没跑完就先回"准备中"，下次同样的调用接着拿
    const digest = createHash('sha1').update(stableStringify(args)).digest('hex').slice(0, 12);
    const job = jobs.get(`${tool.name}-${digest}`, (inner) => tool.run(args, { ...inner, jobId: `${tool.name}-${digest}` }));
    const current = await jobs.wait(job, tool.softMs ?? CONFIG.softDeadlineMs);
    if (current.state === 'done') return toResult(current.value);
    if (current.state === 'error') {
      if (DEBUG) console.error(`[video] ${tool.name} failed:`, current.error);
      return { content: [{ type: 'text', text: `✗ ${errorText(current.error)}` }], isError: true };
    }
    return { content: [{ type: 'text', text: preparingText(current, tool.name) }] };
  }

  async function handle(msg) {
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        return send({
          jsonrpc: '2.0', id,
          result: {
            protocolVersion: KNOWN_PROTOCOLS.includes(requested) ? requested : '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'video-comprehension', version: VERSION },
            instructions: INSTRUCTIONS,
          },
        });
      }
      if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
      if (method === 'tools/list') {
        return send({
          jsonrpc: '2.0', id,
          result: {
            tools: TOOLS.map((t) => ({
              name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations,
            })),
          },
        });
      }
      if (method === 'tools/call') return send({ jsonrpc: '2.0', id, result: await call(params) });
      return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (error) {
      return send({ jsonrpc: '2.0', id, error: { code: error?.code ?? -32603, message: errorText(error) } });
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    // 通知（没有 id）不需要回应
    if (msg.id === undefined) return;
    // 不 await：一次长工具调用不能堵住后面的消息（比如 ping 或另一个工具）
    handle(msg).catch((error) => {
      if (DEBUG) console.error('[video] handler crashed:', error);
    });
  });
  rl.on('close', () => process.exit(0));
  if (DEBUG) console.error(`[video] mcp server ready (data dir: ${process.env.VIDEO_DATA_DIR})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().catch((error) => {
    console.error(`[video] 启动失败：${error?.stack ?? error}`);
    process.exit(1);
  });
}
