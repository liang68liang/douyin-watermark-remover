# 🎬 抖音去水印助手（Douyin Watermark Remover）

粘贴抖音 App 复制的**分享链接 / 分享文本**，一键解析并下载：

- 🖼️ **图文作品** → 所有 **无水印高清原图**（优先 `.jpeg` 原图，最高分辨率），支持逐张下载 / 一键下载全部
- 🎞️ **视频作品** → **无水印 mp4** 在线预览与下载

纯本地运行、接口直连抖音官方分享页、**零第三方依赖**（不依赖任何需付费或可能失效的第三方解析 API）。

---

## ✨ 特性

| 特性 | 说明 |
| --- | --- |
| 一键解析 | 直接粘贴抖音 App 的整段分享文本（自动提取短链），或粘贴作品长链接 |
| 无水印原图 | 图文从 `images[].url_list`（App 展示原图，`~tplv-dy-aweme-images`）取图，**这才是无水印版本**；`download_url_list`（`~tplv-dy-water-v2`）是 App「保存/分享」导出的**带"抖音号"水印**版本，仅作兜底。已实测验证两者差异 |
| 高清优先 | 在同一来源内按 `jpeg > png > webp` 优选，并剔除缩略变换参数，尽量拿到原尺寸高清图 |
| 无水印视频 | 视频取 `play_addr` 并把 `playwm → play`（或由 `video_id` 构造直链），返回无水印版本 |
| 多候选回源 | 解析出的直链逐一探测，自动把当前可用且无水印的地址排到最前，提高成功率 |
| 代理下载 | 图片/视频经本地服务回源（带移动 UA / Referer / Cookie），规避浏览器跨域与 CDN 防盗链 |
| 一键下载全部 | 图文按顺序逐个触发下载（不打包、不压缩、不落盘中转），每张都是独立原图文件 |
| 隐私安全 | 全程只与 `*.douyin.com` 等抖音官方域名通信，不上传任何数据到第三方 |
| 兜底接口 | 分享页失效时自动回退 `web/aweme/detail` API（自动获取 `ttwid`） |

## 📦 目录结构

```
douyin-watermark-remover/
├── server.js            # 服务端（零依赖，Node 内置模块实现全部功能）
├── public/
│   ├── index.html       # 前端页面
│   ├── style.css        # 样式
│   └── app.js           # 前端逻辑
├── package.json
├── start.bat            # Windows 双击启动
└── README.md
```

## 🚀 快速开始

需要本机安装 [Node.js](https://nodejs.org/) 16+（无需 `npm install`，零依赖）。

**方式一：Windows 双击**
双击 `start.bat`，然后浏览器打开 `http://localhost:3000`。

**方式二：命令行**

```bash
cd douyin-watermark-remover
node server.js
# 或 npm start
```

然后浏览器访问 **http://localhost:3000**。

自定义端口：`PORT=8080 node server.js`（Windows PowerShell：`$env:PORT=8080; node server.js`）。

## ✅ 自测（可选）

```bash
node test.js     # 或 npm test
```

内置 13 项离线单元测试：链接提取、作品 ID 识别、`_ROUTER_DATA` 提取、
图文原图优选（jpeg > png > webp）、视频 playwm→play 无水印替换等。

## 🎯 使用方法

1. 打开抖音 App，进入某个 **图文或视频作品** → 点「分享」→「复制链接」；
2. 打开本工具页面，把分享文本（形如 `8.88 复制打开抖音… https://v.douyin.com/xxxx/ …`）粘贴进输入框（可点「📋 粘贴」读剪贴板）；
3. 点击 **🚀 一键解析无水印**；
4. 图文：逐张「下载原图」，或点「⬇ 下载全部」一次性逐个保存全部原图（浏览器可能提示“允许下载多个文件”）；视频：预览后「下载无水印视频」。

## 🔬 实现原理

借鉴并综合了 GitHub 上多个开源方案（[belingud/douyin-downloader-skill](https://github.com/belingud/douyin-downloader-skill)、[boredbar9527/douyin-download-skill](https://github.com/boredbar9527/douyin-download-skill)、[Evil0ctal/Douyin_TikTok_Download_API](https://github.com/Evil0ctal/Douyin_TikTok_Download_API) 等）的成熟思路：

```
分享文本/链接
  → 提取短链 v.douyin.com/xxx（或作品长链）
  → 携带移动端 UA 跟随 302 重定向 → 得到真实作品 URL
  → 从 URL / query 提取 aweme_id 与类型（video / note）
  → 请求 https://www.iesdouyin.com/share/{video|note}/{aweme_id}/
      解析 HTML 内嵌的 window._ROUTER_DATA（无需登录、无需签名）
  → 深度遍历 loaderData 找到 aweme item
       ├─ images[]   → download_url_list / url_list 取 .jpeg 原图  （无水印）
       └─ video      → play_addr 中 playwm 替换为 play            （无水印）
  → 若分享页失败 → 兜底请求 www.douyin.com/aweme/v1/web/aweme/detail/
      （自动通过 ttwid.bytedance.com 注册获取 ttwid cookie）
  → 浏览器经本服务 /api/media 代理回源预览与下载
```

> 为什么需要本地服务器而不是纯静态网页？
> 抖音接口与 CDN 对浏览器直连存在 **CORS 限制、移动端 UA 校验、Referer 防盗链** 等约束，
> 纯前端页面拿不到最终资源。本地小服务可以像桌面工具一样代理请求，因此最可靠。

## ❓ 常见问题

| 现象 | 原因 / 处理 |
| --- | --- |
| 提示「未在文本中找到抖音链接」 | 粘贴的不是抖音分享内容，请确认文本中含 `v.douyin.com` 或 `douyin.com/video…` 链接 |
| 提示「解析失败：作品可能已删除…」 | 作品已删除 / 私密 / 不可见（地区限制）；或抖音接口临时调整，稍后再试或升级本工具 |
| 图片/视频下载返回 403 | 被 CDN 限流：稍等几秒点击「重新解析」（会重新探测可用直链）后下载 |
| 图片带"抖音号"水印 | 已修复：工具现在只取 `images[].url_list`（App 展示原图，无水印），不再用带水印的 `download_url_list`。请点击「重新解析」获取无水印原图 |
| 提示「解析结果已过期」 | 解析结果缓存 10 分钟，点「重新解析」即可 |
| 拿到的是图集但想看更多原图 | 请确认你粘贴的是作品分享链接而非某个主页链接 |
| 端口被占用 | `PORT=xxxx node server.js` 换端口 |

## ⚖️ 免责声明

本项目仅供 **学习交流与个人备份** 使用。请仅下载**你拥有版权、已获作者授权或明确允许下载**的内容，
尊重创作者权益。使用本项目造成的一切后果由使用者自行承担。若侵犯了您的权益，请联系作者删除。

## 📄 License

MIT
