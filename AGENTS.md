# EMOS_on Project Memory

新开对话时请先阅读本文件，用它接上当前项目上下文。不要在本文件保存 token、账号、Cookie 或其他密钥。

## 用户偏好

- 默认用中文沟通。
- 用户通常希望直接实现，不只给方案。
- 不要调用浏览器自动化验证；此前调用浏览器会导致 Codex 闪退。优先使用本地代码检查，例如 `node --check src\app.js`。
- 前端改动保持现有静态 HTML/CSS/JS 风格，不引入新框架。

## 项目概况

- 工作目录：`D:\VScode\EMOS_on`
- 技术栈：Node.js + Express 静态前端。
- 关键文件：
  - server/index.mjs：本地 Express 服务、登录回调、TUS 上传代理、multipart 上传代理。
  - server/rename.mjs：重命名纯函数（模板引擎、Title Case、字幕伴随）。
  - server/enrich.mjs：TMDb 联网补全（缓存、静默降级）。
  - `src/index.html`：页面结构。
  - `src/app.js`：主要业务逻辑。
  - `src/styles.css`：样式。
  - `api.postman_collection.json`：EMOS API 参考。

## 已实现/当前状态

- 导航：
  - 桌面端左侧显示，移动端底部显示。
  - 默认 5 个菜单：主页、媒体、片单、上传、更多。
  - 已删除商城、订单、商户入口。

- 上传页：
  - 支持视频/字幕/文件夹选择。
  - 上传时根据文件名识别 `vl-xxx`、`ve-xxx` 目标编号。
  - 解析失败时支持用户手动搜索并选择目标。
  - 上传流程使用 `/api/upload/getUploadToken`、本地 `/api/upload/tus`、`/api/upload/video/save` 或 `/api/upload/subtitle/save`。
  - video 类型已切换到 multipart 分片协议（`file_storage=zn_r2_upload`），凭证校验已允许无 `upload_url` 的 multipart 响应。

- 下载重命名（复刻 mnamer 风格）：
  - 纯函数在 `server/rename.mjs`，联网补全在 `server/enrich.mjs`（TMDb，带 6h 内存缓存，失败静默降级本地）。
  - 命名模板引擎 `formatMediaName`：占位符 `{series}/{season}/{episode}/{title}/{name}/{year}/{quality}/{group}/{container}/{extension}`，数字可补零如 `{season:02}`；空字段自动折叠前导分隔符；可选 Title Case（`strTitleCase`，规则同 mnamer，小写例外词需前后都紧邻分隔符才小写）与替换 `&→and` 等。
  - `suggestMediaRename(fullPath, rootDir, sourceHint, style, options)`：`style` 为 compact/full 默认模板；`options` 可传 `format`、`titleCase`、`overrides`（联网补全结果）。幂等不变量：默认 compact 保持 `剧名-sXXeYY` 连写。
  - 字幕伴随重命名：`subtitleCompanionMoves` 把同名 `.srt/.ass/.ssa/.sub/.idx/.vtt`（含语言后缀）跟随主视频改名。
  - 配置项（`server/index.mjs` / aria2 设置弹窗）：`aria2RenameFormat`、`aria2RenameTitleCase`、`aria2RenameEnrich`（TMDb 补全开关）、`aria2RenameLanguage`（默认 zh-CN）、`aria2RenameSubtitle`、`tmdbApiKey`。前端控件在 aria2 设置弹窗的「重命名高级设置」折叠块。
  - 断言脚本：`scripts/check-rename.mjs`（19 个用例，含回归、模板、Title Case、字幕伴随）。

- aria2 下载：
  - 已有暂停/恢复和失败项单项重试。
  - 队列级操作为「恢复下载」：失败项重新排队，已有临时文件交给 aria2 `continue=true` 做断点续传。
  - 服务端启动和下载面板会扫描下载目录中的 `.aria2` 缓存文件，显示文件名与已下载体积；能和持久化队列按文件名匹配的缓存会自动挂回恢复队列。

- 媒体页：
  - 只保留片库模块。
  - 默认加载前 20 条：`/api/video/list?page=1&page_size=20&with_media=1`。
  - 搜索、类型筛选、分页仍保留。
  - 点击列表片名/行进入详情页。

- 媒体详情页：
  - 只保留影片信息卡和季集列表；“资源与字幕”卡片已删除。
  - 电视剧详情加载 `/api/video/{video_id}/season`。
  - 季集列表左侧对齐、纵向排列。
  - 每个季条目显示 `有资源` 或灰色 `无资源` 标签，未选中状态也显示。
  - 点击某一季展开后，展开内容显示在当前季条目下方，而不是列表底部。
  - 展开季时加载剧集和资源：
    - 剧集：`/api/video/{video_id}/episode?season_number`
    - 资源：优先按季调用 `/api/video/media/list`；必要时再按每集 `episode_id` 补拉。
  - 每集行 `small` 显示 `ve-xxx`、播出日期、时长、视频体积、上传时间。
  - 每集的 `资源` 和 `字幕` 是可点击按钮。
  - 点击 `资源` 或 `字幕` 会弹出详情上传窗口，可直接上传新文件到当前集的 `ve-xxx` 目标下：
    - 资源按钮只接受视频文件。
    - 字幕按钮只接受字幕文件。
    - 上传完成后刷新当前展开季数据。

## 实现注意事项

- 不要把媒体页恢复成资源/片库多 tab；用户明确要求媒体界面只需要片库模块。
- 不要重新加入商城、订单、商户。
- 详情页上传弹窗复用了 `uploadBoundFile`，上传页队列也使用这个底层函数。
- 若要验证，优先运行：
  - `node --check src\app.js`
  - `node --check server\index.mjs`
- 当前目录不是 git 仓库，`git diff` 不可用。


## VPS 部署

- VPS（yuusei）上为 Node 直接运行 + systemd，服务文件 /etc/systemd/system/emos-on.service，工作目录 /opt/EMOS_on，端口 3000。
- 部署文档见 DEPLOY_VPS.md（无 Docker/Caddy 要求；如需 HTTPS 用 Nginx/OpenResty 反向代理）。
- 上传相关 API 使用 https://api.emos.best，其他 EMOS 接口仍使用 https://emos.best。
- EMOS token 不写入 server/config.json，统一存 data/auth-token.json；/api/config 不下发 token。
- 公网部署必须保护整个站点：站点内保存 EMOS token 且可执行上传等账号级操作。
- Express 已启用 trust proxy，用于在反向代理后正确生成 HTTPS 登录回调地址。
