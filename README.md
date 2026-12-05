# 看视频 · Video Comprehension

让 WorkBuddy 真正"看"视频的插件：贴一个视频链接（或本地视频），它不是去读简介、也不是让人转述，而是把视频变成**带编号的分镜图 + 时间索引 + 对齐到每一格的台词**，自己看、自己听。

- **分镜图**：每个格子取一个镜头里最清晰的一帧，左上角烧入格号；快剪的段落自动摊成 k×k 小格；底部是和画面同时间轴的音频条带（响度 / 静音 / 切点）。
- **索引**：`cell 3 (r1c3) = 01:49.16-02:01.92` + 这段的台词，可以精确引用"第几格第几分几秒"。
- **细看**：对某一格高清重看，字幕、人脸、屏幕上的字都看得清。
- **台词**：有字幕轨用字幕；没有就抽音频交给 WorkBuddy 内置的音频转写，再把结果对齐到每一格。

分镜算法移植自开源项目 [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard)（MIT，见 [NOTICE.md](NOTICE.md)），本仓库做的是把它带到 WorkBuddy：标准 MCP 工具、页面嗅探兜底、宿主转写回填。

## 能看哪些视频

| 来源 | 怎么取 |
|---|---|
| yt-dlp 支持的 1700+ 站点（B站、抖音、快手、优酷、腾讯视频、爱奇艺、微博、YouTube、X、Vimeo…） | yt-dlp 解析，下载低清副本扫描，细看时回到原始流取高清帧 |
| 直链（`.mp4` / `.webm` / `.mov` / `.m3u8` / `.mpd`） | 同上 |
| **yt-dlp 认不出的网页**（播放器由 JS 渲染、媒体地址藏在页面脚本里） | **页面嗅探**：先抓 HTML 和脚本找媒体直链（一两秒）；找不到再用无头 Edge / Chrome 真的打开页面、点播放，监听网络请求拿到播放器实际请求的地址和请求头 |
| 本地文件 | 直接读 |

做不到的（设计上不做）：DRM 加密和付费内容、需要登录才能看的视频、直播流。嗅探用的是全新的临时浏览器配置，不带你任何登录态。

## 组件

```
video-comprehension/
├── .codebuddy-plugin/plugin.json   插件清单
├── mcp.json                        video 连接器：本地 MCP 服务（stdio）
├── skills/watch-video/SKILL.md     技能：教模型何时、按什么顺序用这些工具
├── ai.workbuddy/assets/icon.svg    图标
├── server/
│   ├── index.mjs                   MCP 服务入口（零 npm 依赖）
│   ├── tools.mjs                   5 个工具的 schema 与实现
│   ├── sniff.mjs                   页面嗅探（静态 + 无头浏览器 CDP）
│   ├── env.mjs / jobs.mjs          数据目录与配置 / 后台任务
│   └── storyboard/                 分镜算法层（移植自 dsh-video-storyboard）
│       ├── pipeline.js scan.js plan.js density.js segments.js flash.js
│       ├── sheet.js frames.js audio.js probe.js format.js …
│       └── source.js transcript.js subtitles.js   取流入口 / 台词层（重写）
└── third_party/                    上游许可证
```

### 工具

| 工具 | 作用 |
|---|---|
| `video_probe` | 只读元数据、不下载：标题、时长、分辨率、音轨 / 字幕、可用清晰度 |
| `video_storyboard` | 分镜图 + 索引；支持 `from` / `to` 窗口、`cells` / `sheets`、`textOnly` 分页 |
| `video_zoom` | 对某一格（`cellId`）或时间段高清重看 |
| `video_transcript` | 把转写结果回填到格子上；不传 `text` 时读回已有转写 |
| `video_locate` | 纯文本定位：某句话在第几秒 |

## 环境

- **WorkBuddy**（自带 Node 22；浏览器嗅探需要 Node 22+ 的内置 WebSocket）
- **ffmpeg + ffprobe**（必需）：在 PATH 上，或用 winget 装的便携包也能自动找到
- **yt-dlp**（看链接时必需；只看本地文件可以没有）：`winget install yt-dlp` 或 `pip install -U yt-dlp`
- **Edge 或 Chrome**（仅当静态嗅探找不到时才用）：自动查找，也可在 `config.json` 指定

不需要 `npm install`，不打包 ffmpeg / yt-dlp / 浏览器 / 模型。

## 启用

1. 插件已注册到 WorkBuddy 的本地插件市场 **workbuddy-plugins-local**。在 WorkBuddy 的插件管理里安装 / 启用「看视频」。
2. 在连接器管理里启用 **video** 连接器（本地服务，无需授权）。
3. 新开一个对话，贴一个视频链接试试："帮我看看这个视频讲了什么 <链接>"。

## 可选配置

`<数据目录>/config.json`（数据目录由 WorkBuddy 注入；脱离 WorkBuddy 用 CLI 调试时是 `~/.video-comprehension`）。所有字段都可省略：

| 字段 | 默认 | 说明 |
|---|---|---|
| `cookies` | `""` | Netscape 格式 `cookies.txt` 的路径。只在要看"需登录才给高清 / 字幕"的站点时才需要；等同你的登录凭证，别外传 |
| `sniff` | `true` | yt-dlp 认不出网页时是否启用页面嗅探 |
| `browserPath` | `""` | 嗅探用的浏览器可执行文件；留空自动找 Edge / Chrome |
| `ytdlpPath` / `ffmpegPath` / `ffprobePath` | `""` | 显式指定可执行文件；留空自动查找 |
| `defaultScanHeight` / `defaultZoomHeight` | `360` / `1080` | 链接来源下载副本的清晰度上限 / 细看时读取原始流的最大清晰度 |
| `mediaMaxMb` | `4096` | 下载的视频副本总共最多占多少 MB，超了按最久未用删除 |
| `softDeadlineMs` | `40000` | 单次工具调用最多等多久；超过先回"准备中"，任务在后台继续 |
| `maxInlineImages` | `8` | 一次结果里最多内联多少张分镜图，多出的只给文件路径 |
| `terms` | `{}` | 转写术语校正表（错写 → 正确写法），例如 `{"苍野": "沧野"}` |

缓存都在数据目录下：`media/`（视频副本与音频）、`cache/`（扫描结果与转写）、`out/`（分镜图 PNG，可直接打开）。

## 调试

```bash
node server/cli.mjs call  video_probe '{"input":"<链接或路径>"}'      # 直接跑一个工具（不限时）
node server/cli.mjs call  video_storyboard '@args.json'              # 参数放文件里
node server/cli.mjs sniff <url> [--browser]                          # 只看嗅探结果，不下载
node server/cli.mjs tools                                            # 列出工具
```

## 已知限制

- 长视频（几十分钟以上）第一次分析要几分钟：要下载整条视频并逐帧扫描，属正常现象；之后的细看、回填、定位都快（命中缓存）。
- 极小的画面改动（PPT 上多一行字）在 64×36 的扫描分辨率下不可见；连续运镜时"切点数"不可靠（清单会标注）。
- 只有 720p / 1080p 单档的视频（比如很多课程页），扫描副本也只能下最高那档，体积较大。
- 海外站点（YouTube 等）需要本机网络能直连。

## 许可

MIT，见 [LICENSE](LICENSE)；分镜算法层的上游署名见 [NOTICE.md](NOTICE.md)。
