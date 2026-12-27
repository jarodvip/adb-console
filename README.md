# ADB 设备实时监测

一个本地 Web 控制台，通过 `adb` 实时监测 Android 手机 / 电视盒子的运行状态，并提供应用管理与文件管理：

- **概览**：CPU（总占用 + 每核曲线/进度条）、内存、存储分区（含进度条）、网络速率、负载与处理器信息、Top 进程表（点击表头可按 CPU / 内存排序）
- **添加设备**：侧栏底部「＋ 添加设备」打开弹窗：
  - USB 页实时列出已插设备及其状态（已授权 / 待授权 / 离线），点「使用」切换，插拔约 1 秒自动刷新，可手动「重新扫描」
  - 无线页输入 `IP` 或 `IP:端口`（默认 5555）连接；最近连接过地址保存为快捷标签一键重连；Android 11+ 支持在同一弹窗内输入「配对地址 + 6 位配对码」完成 `adb pair`
  - 无线地址会被记住，重启 adb 或服务启动时自动后台重连（两轮、间隔 1.5 秒，每个地址 4 秒超时；仍失败则自动重启一次 adb 再连）
  - 无线连接卡死（`No route to host` / `device not found`，常见于 adb 宿主跑久、电视休眠唤醒后）会自动恢复：连续两次采集失败先 `disconnect` + `connect`，仍不行就重启 adb 宿主并重连，页面右下角会有提示，全程无需手动点「重启 adb」
  - 已记住的无线设备突然从 `adb devices` 里消失时，后台每 30 秒最多静默 `adb connect` 一次尝试把它拉回来（不会拖慢轮询，也绝不会重连用户刚手动断开或未记住的地址）
- **应用管理**：列出用户/系统应用（`pm list packages -f`），搜索过滤、按包名排序、启动、停止、清除数据、导出 APK、**安装 APK（选文件或直接把 `.apk` 拖进应用页）**、卸载，点击行展开详情（版本、版本号、首次安装时间、权限数等）。安装走 `adb install -r`，覆盖安装保留数据，失败码（签名不一致、空间不足、版本降级、设备策略限制等）会翻译成可读原因
- **文件管理**：浏览目录（`ls -la`）、进入/返回上级、上传（支持拖拽整批文件到页面，带总进度与失败列表）、下载、新建文件夹、重命名、删除、按名称/大小/修改时间排序、图片与文本预览（`txt/log/json/xml/...` 直接读取，超过 256KB 截断）、**文本在线编辑（≤256KB，保存前二次确认，自动把原文件备份为 `<name>.bak`）**、**多选批量操作（批量删除、选中文件打包成 zip 下载，合计 ≤200MB）**
- **多设备总览墙**：点侧栏「总览墙」或按 `W`，把在线/离线的所有设备铺成网格，每块卡片实时显示 CPU（含迷你曲线）、内存、温度、亮屏状态、运行时长、下行速率和该设备的告警摘要，可按 CPU / 内存 / 温度 / 型号排序（选择会记住）；点卡片进入对应设备详情，设备在墙视图下照常轮询，地址栏为 `#wall`，刷新后仍停在总览墙。墙上一台设备也没有时自动回到空状态，未授权/离线设备的卡片会灰显并写出原因和最后在线时间
- **阈值告警**：CPU / 内存 / 温度超过阈值（`ALERT_CPU` / `ALERT_MEM` / `ALERT_TEMP`，默认 90% / 90% / 80°C）或设备离线、采集失败时，顶栏下出现告警条，侧栏与总览墙上的设备亮黄点；点告警条芯片可跳转到对应设备，「忽略 5 分钟」按告警类型静默，开启桌面通知后系统弹窗提醒（同类告警 10 分钟内只弹一次）
- **安全加固**：设置 `ADBMON_TOKEN` 后所有 HTTP 接口需 Bearer / cookie / `?token=`，WS 握手需 `/ws?token=`（页面首次打开弹令牌框，本地记住），下发 cookie 带 `HttpOnly`，页面脚本读不到令牌；`ADBMON_READONLY=1` 只读模式隐藏全部写操作按钮，服务端对所有非 GET 请求返回 403；默认只监听 127.0.0.1，非回环监听且无令牌时启动告警，README 附 nginx 反代示例
- **主题与 PWA**：深/浅色主题由 CSS 变量统一驱动，默认跟随系统，点顶栏 🌓 在「跟随系统 → 深色 → 浅色」间切换并把选择记在 `localStorage`（页面 head 里的内联脚本在首帧前设好 `data-theme`，刷新不闪屏），图表 / 总览墙 / logcat 配色随主题重绘；`manifest.json` + service worker 把静态壳（`/`、`/style.css`、`/app.js`、`/manifest.json` 与两个图标）缓存到本地，`/api/*` 与 WebSocket 一律不走缓存，手机「添加到主屏幕」后独立窗口运行；键盘快捷键：`1-4` 切换标签、`R` 立即刷新设备、`/` 聚焦当前页搜索框、`Esc` 关闭弹窗、`W` 切换总览墙（输入框聚焦或弹窗打开时不误触发）
- 另外保留：实时截图（滚轮缩放 / 拖拽平移 / 双击复位，下载带序列号与时间戳，自动刷新间隔 1/2/5/10s，失败提示具体原因且保留上一张成功图，全黑帧检测提示）、电源菜单（唤醒 / 息屏 / 重启 / 关机，危险操作有自定义确认框）、实时 logcat（级别/关键词过滤、暂停、下载，FATAL/ANR 行高亮）、重启 adb、无线连接自动恢复
- **URL 深链**：地址形如 `http://127.0.0.1:8787/#10.10.10.107%3A5555/files`，刷新或分享链接可直接打开指定设备的指定标签页；`#wall` 对应多设备总览墙（快捷键 `W` 可来回切换，输入框内不拦截；`1-4`/`R`/`/`/`Esc` 见上文快捷键说明）
- **响应式布局**：≥1100px 侧栏+工作区两栏、概览三列；≤900px 上下堆叠、设备列表横向滑动；≤560px 工具栏/标签自适应，无横向溢出

## 快速开始

```bash
npm install
npm start
```

浏览器打开 <http://127.0.0.1:8787>。

脚本会自动探测 adb 路径（`~/Library/Android/sdk/platform-tools/adb`、`/opt/homebrew/bin/adb` 等），也可以用环境变量指定：

```bash
ADB_PATH=/path/to/adb npm start
```

其他环境变量：`PORT`（默认 8787）、`HOST`（默认 127.0.0.1，局域网访问设 `HOST=0.0.0.0`）、`POLL_MS`（默认 3000）、`MAX_UPLOAD`（单文件上传上限，默认 4GB）、`INSTALL_TIMEOUT`（APK 安装超时，默认 180 秒）、`ADBMON_DATA_DIR`（记忆的无线设备存放目录，默认 `./data`）、`ALERT_CPU` / `ALERT_MEM`（默认 90，单位 %）、`ALERT_TEMP`（默认 80，单位 °C）、`ADBMON_TOKEN`（可选访问令牌，见「安全」）、`ADBMON_READONLY`（设为 `1` 开启只读模式）。告警阈值只做提醒、不会对设备执行任何操作。

> 把 `HOST` 设为 `0.0.0.0` 会让本机 adb 能力暴露给局域网；设置 `HOST` 为非回环地址却没设 `ADBMON_TOKEN` 时启动会打印警告。局域网/反代场景建议同时设置令牌（或再叠加只读模式）。

> 8787 端口可能被其他项目占用，如启动时提示 `EADDRINUSE`，用 `PORT=8788 npm start` 换个端口。

## 部署（上线）

要求 Node.js ≥ 20，只依赖 express / ws 两个包，无构建步骤：

```bash
npm ci --omit=dev
PORT=8787 HOST=127.0.0.1 npm start
```

建议用进程管理器守护，去掉 `HOST` 的取值尽量保持回环地址：

```ini
# /etc/systemd/system/adb-monitor.service
[Unit]
Description=ADB 设备控制台
After=network-online.target

[Service]
WorkingDirectory=/opt/adb-monitor
ExecStart=/usr/bin/node server/index.js
Environment=PORT=8787 HOST=127.0.0.1
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

运行中的服务提供：

- `GET /api/health`：健康检查（可接监控/探针）
- `SIGINT/SIGTERM`：优雅退出，停止轮询、关闭 logcat 子进程与 WebSocket 连接
- 端口被占用时启动即报错退出，并提示换端口
- 上传临时文件超过 24 小时会在下次启动时自动清理

数据目录 `./data`（可用 `ADBMON_DATA_DIR` 修改）保存已记住的无线设备，部署时为该目录分配可写权限。

## 安全（鉴权 / 只读）

### 访问令牌 `ADBMON_TOKEN`

```bash
ADBMON_TOKEN=please-change-me npm start
```

- HTTP 接口要求 `Authorization: Bearer <ADBMON_TOKEN>`，或携带鉴权后下发的 cookie；`?token=<ADBMON_TOKEN>` 也接受（用一次即下发 cookie，方便 `<img>` / 下载直链）。
- WebSocket 握手要求 `/ws?token=<ADBMON_TOKEN>`，未带令牌直接 401 关闭。
- 截图（`/api/screenshot/...`）和文件下载都走同一中间件，无法绕过。
- 页面首次打开会弹出输入框，输入后令牌存 `localStorage`（`adbmon.token`），之后所有请求自动带 Bearer。
- 鉴权后下发的 cookie 带 `HttpOnly; SameSite=Lax`：`<img>` / 下载直链自动可用，同时页面脚本无法读取令牌（降低 XSS 直接窃取的风险）。HTTP 下未加 `Secure`，是为了保证 `http://127.0.0.1` 也能正常携带；走 HTTPS 时建议在 nginx 侧补 `Secure`。
- **未设置 `ADBMON_TOKEN` 时没有任何鉴权，行为与之前完全一致。**

### 只读模式 `ADBMON_READONLY=1`

所有 `POST` / `PUT` / `PATCH` / `DELETE` 一律返回 403（`{"ok":false,"code":"readonly"}`，提示「只读模式」），前端同时隐藏安装、上传、删除、重命名、编辑、电源、添加设备等会写设备的按钮。`GET` 接口（快照、截图、下载、详情）不受影响，适合大屏只读展示。令牌与只读可同时开启：先验令牌（401），再判只读（403）。

### nginx 反向代理示例

```nginx
server {
    listen 443 ssl;
    server_name tv.example.internal;
    ssl_certificate     /etc/nginx/certs/tv.crt;
    ssl_certificate_key /etc/nginx/certs/tv.key;

    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # WebSocket 升级
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600s;

        # 上传 APK / 大文件
        client_max_body_size 6g;
        proxy_request_buffering off;
    }
}
```

`Authorization`、`Cookie` 和 `?token=` 都会被原样转发，令牌与只读在 Node 侧生效；如需再加一层入口防护，可在 nginx 上叠加 `auth_basic` 或 IP 白名单。

### 其他底线

- 默认只监听 `127.0.0.1`；改 `HOST` 但没有令牌时启动会打印警告。
- 根路径 `/` 禁止写入/删除，空路径直接 `400`；批量删除 / 打包最多 200 个文件，避免超长 shell 命令与部分完成。
- 所有 shell 参数单引号转义，避免命令注入。
- 防点击劫持/嗅探：响应带 `X-Content-Type-Options: nosniff`（反代若需更全，可在 nginx 加 `X-Frame-Options`、HSTS）。
- 错误统一为 JSON：`{"ok":false,"code":"...","message":"..."}`；`/api` 下未知路径返回 JSON 404，非法 JSON 请求体返回 400（`bad_json`），请求体超过上限返回 413（`too_large`），服务端异常日志只留在服务端、不把堆栈和绝对路径回给浏览器。
- WebSocket 收到非法帧只关闭那一条连接，不会拖垮服务端进程；向慢客户端推送时会检查 `bufferedAmount`，积压过多直接丢弃该批数据。

## 主题与 PWA

### 主题

- 默认「跟随系统」：`prefers-color-scheme` 变化时页面实时切换；也可以在顶栏点 🌓 手动选深色 / 浅色，选择保存在 `localStorage('adbmon.theme')`，刷新后保持。
- 全部颜色集中在 `public/style.css` 顶部的 CSS 变量里，`html[data-theme="light"]` 覆盖一套浅色值；图表、迷你曲线与 logcat 的颜色在绘制时从 `getComputedStyle` 读当前变量，切换主题即按新配色重绘。
- 首帧在 `<head>` 的内联脚本里就把 `data-theme` 设好（早于样式表应用），不会出现深色页面先闪一帧白底。

### PWA（添加到主屏幕）

- `public/manifest.json` 声明名称、`start_url: "/"`、`display: standalone`、`theme_color` 与 192/512 图标；`public/sw.js` 只管静态壳：install 时预缓存 `['/', '/style.css', '/app.js', '/manifest.json', '/icons/*.png']`，activate 清理旧版本缓存，fetch 只处理同源 `GET` 且非 `/api/*`、非 `/ws`。
- 手机 / 平板浏览器菜单里的「添加到主屏幕」即可从图标独立打开；Chrome 上 Lighthouse 的 PWA 安装条件（manifest + 图标 + 注册的 service worker）均满足。
- **改了静态文件要手动把 `public/sw.js` 头部的 `VERSION` 加 1**，否则浏览器会继续用缓存里的旧壳（缓存优先，虽然会后台静默更新，但版本号是最可靠的刷新手段）。
- 图标是按脚本生成的：`node scripts/gen-icons.js` 会重画 `public/icons/icon-192.png` 与 `icon-512.png`（纯 Node zlib 拼 PNG，无第三方依赖）。
- 注意：浏览器只在 **HTTPS 或 localhost** 下允许注册 service worker。用局域网 `http://IP:8787` 打开时页面与功能完全正常，「添加到主屏幕」也可用，但离线缓存壳不会生效——需要时按上文用 nginx + 证书走 HTTPS。

## 无线调试提示

大多数 Android 11+ 可在「开发者选项 → 无线调试」配对，直接在页面「添加设备 → 无线连接 → 首次无线连接？」里填配对地址和配对码即可；老盒子需先在其 Shell 里执行：

```bash
adb tcpip 5555
adb connect 192.168.1.66:5555
```

测试时设备需保持亮屏并已授权本机，未授权设备会显示「未授权」状态。

## HTTP / WebSocket 接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/devices` | 当前设备快照列表 |
| GET | `/api/health` | 健康检查：运行时长、adb 路径/错误、设备数/在线数/告警设备数、告警阈值、日志流数 |
| GET | `/api/auth/status` | `{"auth":bool,"readonly":bool}`，无需令牌，前端据此决定是否弹令牌框 |
| POST | `/api/connect` | `{"host":"IP 或 IP:5555"}`，`adb connect`，返回设备完整地址 |
| POST | `/api/pair` | `{"host":"IP:配对端口","code":"123456"}`，`adb pair`（Android 11+） |
| POST | `/api/scan` | 立即执行一次设备轮询，返回最新快照 |
| POST | `/api/disconnect` | `{"serial":"..."}` 断开无线设备 |
| POST | `/api/adb-restart` | `adb kill-server && adb start-server`，随后后台自动重连已记住的无线设备 |
| GET | `/api/screenshot/:serial` | 截图（PNG） |
| POST | `/api/devices/:serial/wake` | 发送 `KEYCODE_WAKEUP` 唤醒屏幕 |
| POST | `/api/devices/:serial/power` | `{"action":"wake\|sleep\|stayon\|stayoff\|reboot\|poweroff"}` 电源控制（`poweroff` 走 `reboot -p`） |
| GET | `/api/apps/:serial` | 应用列表（用户/系统） |
| GET | `/api/apps/:serial/detail?pkg=...` | 应用详情 |
| POST | `/api/apps/:serial/action` | `{"action":"start\|stop\|clear\|uninstall","pkg":"..."}` |
| GET | `/api/apps/:serial/apk?pkg=...` | 导出 APK（`pm path` + `exec-out cat` 流式下载） |
| PUT | `/api/apps/:serial/install?name=...` | 请求体为 APK 文件，落盘后 `adb install -r`；返回 `{ok, message, code, detail}`，失败码翻译成中文。可选 `downgrade=1`（允许降级）、`testOnly=1`、`replace=0`（不覆盖） |
| GET | `/api/fs/:serial/list?path=/sdcard` | 目录列表 |
| GET | `/api/fs/:serial/download?path=...` | 流式下载文件 |
| PUT | `/api/fs/:serial/upload?dir=...&name=...` | 请求体为文件内容，流式落盘后 `adb push`；超过 `MAX_UPLOAD` 返回 413 |
| POST | `/api/fs/:serial/mkdir` | `{"path":"/sdcard/NewDir"}` |
| POST | `/api/fs/:serial/rename` | `{"from":"/sdcard/a.txt","to":"/sdcard/b.txt"}` |
| POST | `/api/fs/:serial/delete` | `{"paths":["/sdcard/a.txt"]}` |
| PUT | `/api/fs/:serial/write` | `{"path":"/sdcard/a.txt","content":"...","encoding":"utf8\|base64"}` 在线编辑文本（≤256KB，超限 413），写回前先把原文件备份为 `<name>.bak` |
| POST | `/api/fs/:serial/zip` | `{"paths":["/sdcard/a.txt","/sdcard/b.txt"]}` 批量打包下载（zip，合计 ≤200MB，超限 413、最多 200 个文件；边读边压缩边写响应，客户端中途断开即停止读设备） |

除 `/api/auth/status` 外，设置 `ADBMON_TOKEN` 后所有接口都要求令牌（见「安全」），只读模式下除 `GET`/`HEAD` 外一律 403。出错统一返回 `{"ok":false,"code":"...","message":"..."}`（`bad_json` / `too_large` / `not_found` / `readonly` 等）。

WebSocket `/ws`：服务端每 `POLL_MS` 推送 `{"type":"snapshot",...}`；`{"type":"logcat:start","serial":"..."}` / `{"type":"logcat:stop","serial":"..."}` 控制 logcat 订阅，日志以 `logcat:lines` 批量推送（订阅时先收到一次 `logcat:backlog`，前端整段替换，断线重连不会重复追加）。无线连接自动恢复时额外推送 `{"type":"recover","action":"reconnect|restart","serial":"...","message":"..."}`，前端弹轻提示。spawn 失败时会推送 `{"type":"logcat:status","running":false,"error":"..."}`。开启令牌后握手地址为 `/ws?token=<ADBMON_TOKEN>`。

## 实现原理

- `server/monitor.js` 每 `POLL_MS` 执行一次 `adb devices -l`（同一时刻只有一轮轮询在跑，`/api/scan` 会直接复用进行中的那一轮），对在线设备用**一条**合并的 `adb shell` 命令采集 `/proc/stat`、`/proc/meminfo`、`/proc/uptime`、`/proc/net/dev`、`/proc/loadavg`、`df -k`、`ps`，按“快慢分频”刷新电池/温度/IP 等，减少 adb 往返开销。
- CPU 占用（总/每核）与网络速率基于相邻两次采样的计数差值计算。
- 设备属性通过 `getprop` 获取，10 分钟缓存；分辨率/密度通过 `wm size`、`wm density` 缓存（密度优先取用户改过的 `Override density`）。
- `adb devices` 本身失败（adb 宿主挂掉/端口被占）时，设备状态标记为「未知」并带上 `adb 异常：...`，不会继续把上一轮的指标当成实时数据展示；恢复后自动清除。
- 快照经 WebSocket 推送到页面，前端用 canvas 绘制曲线，无需刷新；快照里每台设备带 `alerts`（阈值越线/离线/采集失败），由 `server/alerts.js` 统一计算。
- logcat 每台设备按需启动一个子进程，仅在有人订阅时存活，行数据按 250ms 批量推送。
- 应用/文件操作全部走 REST；文件上传与 APK 安装都把请求体流式落盘（含 chunked 的字节数兜底限制），上传后 `adb push`、安装后 `adb install -r`，下载用 `adb exec-out cat` 直接回写响应，避免占用内存。
- 在线编辑写回前先用 `cp` 在设备上备份 `<name>.bak`，内容写成临时文件后 `adb push` 回原路径；批量下载先用 `stat -c %s` 预检（缺失/超 200MB 在读取任何数据前就报错），随后逐个 `cat` 读取并从 `zlib.deflateRaw`（异步，不阻塞事件循环）压缩后立即写出本地文件头，最后补中央目录与 EOCD 并 `res.end()`——整包不再堆积在内存里；客户端断开时停止读设备。文件下载失败会回 JSON 错误而不是 200 空文件，已发送响应头后则直接中断连接。
- 无线设备地址持久化在 `data/wireless.json`，服务启动和重启 adb 后按 0s / 1.5s 两轮重连（每个地址 4 秒超时，最坏总耗时约 9.5 秒，不会明显拖慢启动）；仍失败则自动重启一次 adb 再试。已记住的无线设备从列表消失时，monitor 后台节流（每地址 30 秒）`adb connect` 一次。
- `server/recover.js` 负责识别“adb 通道卡死”（`No route to host`、`device not found`、`error: closed` 等连接层错误，区别于权限/解析类业务错误）：同一轮故障中连续 2 次失败触发 `disconnect` + `connect`，重连后再累计 2 次失败则 `kill-server` / `start-server` 并重连记住的设备（5 分钟冷却，冷却期内不再重启 adb）。
- 根路径 `/` 禁止写入/删除，所有 shell 参数做单引号转义，避免注入。
- 鉴权集中在一个 Express 中间件（`server/auth.js`）：按 `Authorization: Bearer` → `?token=` → cookie 顺序取令牌，`timingSafeEqual` 防时序侧信道；WS 在 `verifyClient` 握手阶段校验，失败回 401 不建连；只读中间件排在鉴权之后，写方法统一 403。
- 主题是一组 CSS 变量：`html[data-theme]` 只改变量，容器、表单、滚动条底色、logcat 与图表标签色都引用变量；图表每次绘制前从变量取值，主题切换时触发一次重绘。service worker 注册失败（非 HTTPS / 老浏览器）只是静默跳过，不影响任何在线功能。
- 多设备总览墙完全复用同一条 WebSocket 快照：卡片节点按序列号缓存、原地更新（不打乱滚动与交互），迷你 CPU 曲线取设备自己的历史采样；墙视图不额外增加轮询，只是把详情页的渲染换成多卡片渲染。

## 目录结构

```
server/
  index.js    # HTTP + WebSocket 服务与路由
  monitor.js  # 设备轮询与指标计算
  parse.js    # shell 输出解析（含 df / ps / ls / pm / dumpsys package）
  alerts.js   # 告警阈值与设备告警计算
  recover.js  # 无线连接卡死时的自动恢复策略
  adb.js      # adb 路径探测与执行
  logcat.js   # 日志流进程管理
  apps.js     # 应用列表 / 详情 / 操作 / APK 导出与安装
  files.js    # 文件浏览 / 上传下载 / 增删改 / 在线编辑（.bak 备份） / 批量打包 zip
  remember.js # 记住无线设备地址（data/wireless.json）
  auth.js     # 可选令牌鉴权（Bearer/?token=/cookie）与只读模式中间件
public/       # 前端页面（原生 JS，无构建）
  index.html  # 内联主题引导脚本 + manifest / 图标声明
  app.js      # 控制台逻辑（令牌、主题、图表、总览墙、快捷键……）
  style.css   # CSS 变量主题（深色 :root / 浅色 html[data-theme="light"]）
  manifest.json / sw.js / icons/  # PWA：清单、只缓存静态壳的 service worker、图标（VERSION 改静态文件后手动 +1）
scripts/gen-icons.js  # 生成 PWA 图标（zlib 手拼 PNG，无依赖）
test/         # npm test（91 项）：解析/记忆/告警/恢复策略/失败码翻译/路径校验/令牌鉴权/logcat 生命周期单元测试 + fake-adb 端到端测试（含鉴权、只读模式与畸形 WebSocket 帧等健壮性回归）
  fixtures/fake-adb.js  # 测试用的假 adb（含 install、cp 备份、断连模拟与 FAKE_SERIALS 多设备 / FAKE_DROP_FILE 离线模拟、FAKE_SHOT_BLACK 全黑帧模拟、FAKE_DEVICES_FAIL_FILE 模拟 adb devices 失败），端到端测试无需真实设备
  fixtures/sleepy-logcat.js  # 忽视 SIGTERM 的假 logcat，用来复现 stop → start 的竞态
PROMPTS.md    # 迭代开发用的提示词系统（固定上下文块、模板、路线图）
```

## 迭代开发

`PROMPTS.md` 提供了循环开发的提示词系统：每轮粘贴「固定上下文块 + 迭代提示词」，按验收标准验收，再用复盘提示词生成下一轮。内含 N1–N10 的现成迭代（列表体验、告警、多设备总览、截图工具、文本编辑、APK 安装、性能与重连、安全加固、主题/PWA、可观测）与每轮都不变的质量闸门。

## 已知限制

已在小米电视（MiTV-ASTP0，Android 9，Intel 4 核，1920×1080，2GB RAM，`10.10.10.107:5555`）上实测：设备监控、应用列表/详情/启动/停止/导出 APK、文件浏览/上传（含拖拽）/下载/预览/新建/重命名/删除、屏幕唤醒、logcat、重启 adb 后自动重连均正常；APK 安装（含失败码翻译）、连接自动恢复、多设备总览墙、文本在线编辑（`.bak` 备份）与批量打包 zip 由 fake-adb 端到端测试覆盖（总览墙用 `FAKE_SERIALS` 模拟 4 台设备，真机只验证过单台）。

- 部分电视盒子固件缺少 `dumpsys power` / 温度传感器输出，对应字段会显示 `--`。
- 设备越多，单轮轮询的 adb 往返越多（每台一次合并 `adb shell` + 定期 `df`/`ps` 等）；设备成规模时把 `POLL_MS` 调大能让总览墙更省 CPU。
- Android 9 部分机型 `/proc/loadavg` 无读权限，负载一行显示为空（不影响其他指标）。
- 少数机型 `screencap` 只能拍到黑帧（如本机测试的小米电视，屏幕实际输出为黑色），属固件限制。
- 已记住的无线设备掉线会被后台节流重连；但用户主动「断开」的设备、未记住的地址不会被自动拉回。
- APK 安装偶尔会在电视屏幕上弹出「是否允许安装」确认框，需要用遥控器点确认；被系统“应用验证”拦截时会返回 `INSTALL_FAILED_VERIFICATION_FAILURE`，页面会提示去开启“允许安装未知来源应用”。
- 卸载使用 `pm uninstall --user 0`（当前用户），失败时回退普通卸载；系统应用通常无法卸载。
- 电源菜单：部分电视盒子忽略 `KEYCODE_SLEEP`（发息屏无效）；`KEYCODE_POWER` 类按键可能让设备进入待机并断开 adbd。
- `adb tcpip 5555` 在部分机型（如本机测试的小米电视）**不跨重启保持**：设备重启后需用 USB 重新执行一次，无线才会恢复。因此远程“重启”后很可能需要接线操作。
- 远程操作前请确认设备有遥控器，关机后无法从本页面再开机。
