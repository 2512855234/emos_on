# VPS 部署说明（Node.js + systemd，Telegram Bot 交互）

本项目为纯 Node.js 20+ 服务端后台服务（零第三方 npm 依赖，无 WebUI）：
- **日常操作全部在 Telegram 客户端完成**：投递直链/AList/PT 链接下载、自动重命名 + TMDb 补全 + 自动识别并上传至 EMOS、异常人工绑定、以及完整片单管理。
- **HTTP 服务仅保留极简登录回调**：`/callback/:uuid`（配合 Telegram `/login` 命令使用）与 `/healthz`；其余路径统一返回 `404`。
- EMOS Token 统一保存在 `data/auth-token.json`（绝不写入 `server/config.json`）。

## 环境要求

- Linux VPS（推荐 Debian / Ubuntu）
- Node.js 20+（无需 `npm install`）
- `aria2c`（处理 HTTP/HTTPS 直链与 AList/OpenList 目录）
- qBittorrent（开启 WebUI，处理 PT 磁力与 `.torrent` 链接；下载路径需本 Node 进程可读写）
- 反向代理（如 Nginx / OpenResty，仅需转发 `/callback/` 给本机端口，用于 HTTPS 快捷登录回调；如改用 `/token` 手动更新 Token，甚至无需对外暴露端口）

## 1. 部署项目文件

将项目同步到 VPS，例如 `/opt/EMOS_on`。不要将 `server/config.json` 或 `data/auth-token.json` 提交到公开仓库：

```bash
scp -r ./EMOS_on root@<vps>:/opt/EMOS_on
```

## 2. 配置 `server/config.json`

编辑 `/opt/EMOS_on/server/config.json`：

```json
{
  "baseUrl": "https://emos.best",
  "publicBaseUrl": "https://your-domain.example.com",
  "uploadApiBaseUrl": "https://api.emos.best",
  "apiBaseUrl": "https://api.emos.best",
  "host": "127.0.0.1",
  "port": 3000,
  "loginName": "EMOS工具",
  "telegramBotToken": "<你的 Bot Token>",
  "telegramAllowedUserIds": ["<你的 Telegram user id>"],
  "telegramPollingEnabled": true,
  "alistToken": "",
  "alistUsername": "",
  "alistPassword": "",
  "alistInboxUrl": "",
  "alistPollIntervalSec": 0,
  "alistDeleteAfterDownload": false,
  "quarkCookie": "",
  "quarkSaveFolderId": "",
  "aria2DownloadDir": "data/aria2-downloads",
  "aria2RpcUrl": "http://127.0.0.1:6800/jsonrpc",
  "aria2RpcSecret": "",
  "aria2AutoStart": true,
  "aria2Executable": "aria2c",
  "aria2QuarkSplit": 8,
  "qbittorrentUrl": "http://127.0.0.1:8080",
  "qbittorrentUsername": "admin",
  "qbittorrentPassword": "",
  "aria2AutoRename": true,
  "aria2RenameStyle": "compact",
  "aria2RenameFormat": "",
  "aria2RenameTitleCase": false,
  "aria2RenameEnrich": false,
  "aria2RenameLanguage": "zh-CN",
  "aria2RenameSubtitle": true,
  "tmdbApiKey": "",
  "aria2DeleteAfterUpload": true,
  "uploadStorage": "zn_r2_upload"
}
```

> 修改 `server/config.json` 后会自动按文件 mtime 生效（修改 `host`/`port` 或初次开启 Telegram 轮询需重启服务）。

## 3. 配置 systemd 服务

创建 `/etc/systemd/system/emos-on.service`：

```ini
[Unit]
Description=EMOS on - Auto Download/Upload Queue & Telegram Bot
After=network.target

[Service]
Type=simple
WorkingDirectory=/opt/EMOS_on
Environment=NODE_ENV=production
# 推荐绑定 127.0.0.1，仅通过反向代理暴露 /callback/
Environment=HOST=127.0.0.1
ExecStart=/usr/local/bin/node server/index.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启动并开机自启：

```bash
systemctl daemon-reload
systemctl enable --now emos-on
systemctl status emos-on
```

## 4. 登录与常用 Telegram 命令

服务启动后，在 Telegram 中与 Bot 对话：
- `/id`：获取你的 user id（首次配置白名单用）
- `/login`：生成 EMOS 快捷登录链接（通过 `publicBaseUrl/callback/:uuid` 自动保存 Token）
- `/token <token或回调链接>`：直接更新 Token（会自动尝试删除消息）并恢复暂停的自动队列
- `/check`：自检 EMOS、aria2、qBittorrent 与 TMDb 状态
- `/dl <链接>`：投递夸克分享链接（含分享文案与提取码） / 直链 / AList 目录 / 磁力 / PT 种子（也可直接粘贴），自动转存并排队下载、重命名补全与识别上传
- `/sync`：扫描固定 AList 收件箱目录（`alistInboxUrl`）将新视频自动入队（也可配 `alistPollIntervalSec` 如 `180` 秒定时自动同步）
- `/status`：查看下载与自动上传队列状态（附暂停/恢复/重试/清空按钮）
- `/manual`：处理自动识别失败或上传失败的文件（绑定 `ve-/vl-` 或搜索选季选集、重命名、重试、删文件）
- `/watch` / `/watchnew` / `/add`：片单浏览、订阅、新建、编辑、删除与增删视频

## 5. 更新与备份

- **更新**：覆盖代码后（保留 `server/config.json` 和 `data/`），执行 `systemctl restart emos-on`。
- **备份**：仅需备份 `server/config.json` 与 `data/`。
