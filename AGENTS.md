# EMOS_on Project Memory

新开对话时请先阅读本文件，用它接上当前项目上下文。不要在本文件保存 token、账号、Cookie 或其他密钥。

## 用户偏好

- 默认用中文沟通。
- 用户通常希望直接实现，不只给方案。
- 不要调用浏览器自动化验证；优先使用本地代码检查，例如 `npm run check`（`node scripts/check-all.mjs`）。
- 仅保留**服务端自动下载/上传队列（含重命名/TMDb 补全）**与**片单管理**相关功能；取消“流水线”概念与开关，新增下载自动入队顺序下载并自动重命名识别上传；全面弃用 WebUI，交互统一使用 Telegram 客户端，仅保留极简 `/callback/:uuid` 网页用于 EMOS 快捷登录回调。

## 项目概况

- 工作目录：`D:\VScode\EMOS_on`（已初始化为 git 仓库）
- 技术栈：纯 Node.js 20+ 原生 ESM，零第三方 npm 依赖（内置 `node:http` 承接极简回调服务）。
- 目录结构：
  - `server/index.mjs`：主入口、模块装配、启动恢复与 `SIGINT`/`SIGTERM` 优雅退出。
  - `server/config.mjs`：配置内存缓存（mtime 失效）、原子落盘、`data/auth-token.json` 读写与路径校验。
  - `server/emos.mjs`：EMOS API 客户端（`api.emos.best`，含超时、Cloudflare 检测、连通自检与片单 CRUD 封装）。
  - `server/alist.mjs`：AList / OpenList 目录与分享链接分页展开（支持静态 token / 账号密码 / guest 自动登录刷新 TTL、目录强制刷新）、轮到下载时实时取新 `raw_url` 与 `header` 透传、收件箱视频扫描与可选远程删除、直链/PT 分流判断。
  - `server/quark.mjs`：夸克分享链接（`pan.quark.cn/s/...`，支持附带提取码或整段分享文案）自动转存至网盘收件箱目录（`quarkSaveFolderId`），刷新 OpenList 缓存并展开其中视频文件入队。
  - `server/downloader.mjs`：服务端顺序下载队列，同时支持 aria2（直链/AList，夸克域名自动限并发并补 Referer/透传 Header）与 qBittorrent（PT 磁力/种子，兼容 v5 `stop`/`start` 与整季多视频扫描），含固定 AList 收件箱去重同步（`data/alist-inbox-seen.json`）与定时轮询，进度落盘节流（5s）。
  - `server/rename.mjs`：mnamer 风格重命名纯函数（模板引擎、Title Case、字幕伴随；自定义模板/Title Case/TMDb overrides 不受早退拦截）。
  - `server/enrich.mjs`：TMDb 联网补全（6h 缓存，按 `aria2RenameLanguage` 分语言缓存，失败静默降级）。
  - `server/identify.mjs`：上传目标识别（复用中文季数解析，支持 4 位集数，带 TTL 剧集缓存）。
  - `server/upload.mjs`：服务端托管上传（Multipart 5 次退避重试、TUS 3 次重试、OneDrive/R2 直传、超时与 `AbortController` 取消、保存并清理本地文件）。
  - `server/upload-queue.mjs`：服务端自动上传队列状态机（`pending_identify → identified → uploading → done`，自动兼容迁移旧 `data/pipeline.json`，认证失败时自动退回 `identified` 避免恢复卡死，支持人工绑定/重命名/重试/删除）。
  - `server/callback.mjs`：极简 `node:http` 回调服务（仅 `/callback/:uuid`、`/callback`、`/callback/token`、`/callback/done`、`/healthz`；尊重 `HOST` 环境变量、同源校验、会话一次性消费、防 `<script>` XSS）。
  - `server/telegram.mjs`：Telegram Bot 长轮询（带客户端超时与优雅中止）及完整交互：
    - 自动队列：`/dl`（也支持直接发链接，提交即自动入队并开始下载/重命名/上传）、`/sync`（扫描 `alistInboxUrl` 固定收件箱入队，支持 `/sync reset` 与定时轮询）、`/status`、`/manual`（绑定 `ve-/vl-` 或交互搜索选季选集、重命名、重试、删文件）、`/pause`、`/resume`、`/clear`。
    - 片单管理：`/watch`（全部/我的/已订阅筛选与翻页、片单详情、查看/移出/搜索添加视频、订阅/取消订阅、编辑名称/简介/标签/公开性、删除片单）、`/watchnew`、`/add`。
    - 认证与运维：`/login`（生成 `/callback/:uuid` 链接）、`/token`（自动删原消息并自检恢复队列）、`/check`、`/config`、`/id`、`/help`。
  - `scripts/check-all.mjs`：一键语法检查 + `check-rename.mjs` + `check-identify.mjs` + `check-server.mjs`。

## 实现与部署注意事项

- 已彻底移除 `src/`（WebUI）、`express` 依赖、媒体库浏览页、浏览器本地上传与 `/lines` 等非核心功能，切勿重新引入。
- EMOS token 统一存 `data/auth-token.json`，绝不写入 `server/config.json`。
- `server/callback.mjs` 默认监听 `HOST=127.0.0.1`（可通过环境变量 `HOST` 或 `config.json` 的 `host` 调整），公网使用 `/login` 时在 `server/config.json` 配置 `publicBaseUrl` 并由反代转发 `/callback/`。
- VPS（yuusei）部署为 Node 直接运行 + systemd（`/etc/systemd/system/emos-on.service`，工作目录 `/opt/EMOS_on`），详见 `DEPLOY_VPS.md`。
- 验证命令：`npm run check`（或 `node scripts/check-all.mjs`）。
