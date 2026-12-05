# NOTICE

## dsh-video-storyboard

`server/storyboard/` 下的分镜算法层移植自 **dsh-video-storyboard**：

- 项目：<https://github.com/SAOS-3624/dsh-video-storyboard>
- 作者：SAOS-3624
- 许可证：MIT，原文见 [`third_party/dsh-video-storyboard-LICENSE.txt`](third_party/dsh-video-storyboard-LICENSE.txt)
- 取自 [JoeXuan123/dsh-chat-comprehension](https://github.com/JoeXuan123/dsh-chat-comprehension) 仓库的 `vendor/dsh-video-storyboard`（版本 0.5.0）

涉及文件：`pipeline.js`、`scan.js`、`plan.js`、`density.js`、`segments.js`、`flash.js`、`sheet.js`、`frames.js`、`audio.js`、`probe.js`、`format.js`、`board.js`、`cache.js`、`media-store.js`、`storage.js`、`direct-url.js`、`locate.js`、`memory.js`、`cells.js`、`injection.js`、`provenance.js`、`transcript-file.js`、`url.js`、`fetch.js`、`ytdlp.js`，以及 `transcript.js`、`subtitles.js`、`binaries.js` 中的一部分。

移植时做的改动：去掉 DSH 宿主专用的部分（本机 / 云端 ASR、OCR 硬字幕校正、从浏览器读 cookies 的自愈），把环境变量和配置路径换成 WorkBuddy 插件约定，转写改为交给宿主的音频转写工具再回填。镜头切分、分格规划、选帧、拼图、清单渲染等算法本身未改动。

## 边界

本插件不托管、不分发任何视频内容，下载的副本只缓存在本机并会自动淘汰；不提供 DRM 绕过、付费内容访问、区域限制绕过或批量抓取能力。能不能下载某个链接取决于你有没有相应授权，请自行确认并遵守目标站点的条款与当地法律。
