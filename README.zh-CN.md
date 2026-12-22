# agentene-browser

**单个 Docker 容器,同时提供 Chrome for Testing 浏览器、可实时观看的远程桌面、以及对外暴露的 CDP 端点。**

[![ci](https://github.com/agentene/browser/actions/workflows/ci.yaml/badge.svg)](https://github.com/agentene/browser/actions/workflows/ci.yaml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![docker image size](https://img.shields.io/docker/image-size/agentene/browser)](https://hub.docker.com/r/agentene/browser)
[![docker pulls](https://img.shields.io/docker/pulls/agentene/browser)](https://hub.docker.com/r/agentene/browser)

[English](README.md) | [简体中文](README.zh-CN.md)

容器在一个入口脚本里拉起全部服务,并作为 PID 1 监管它们:

```
docker run ─┬─ labwc       虚拟 Wayland 桌面(DISPLAY_BACKEND=x11 时为 Xvfb)
            ├─ PulseAudio  虚拟音频
            ├─ Selkies ─── selkies.sock ─────────┐
            ├─ gateway ─┬─ console.sock ─────────┤
            │           ├─ desktop-ws.sock ──────┤
            │           ├─ cdp-gateway.sock ─────┼─ nginx: HTTP / HTTPS / CDP
            │           └─ Chrome (CDP 管道)    │
            └─ auth ────── auth.sock ────────────┘
```

* **带公开 CDP 端点的 Chromium** — 在容器*外部*用 `connectOverCDP("http://localhost:9222")` 接入 [Playwright](https://playwright.dev) / Puppeteer / Selenium。
* **可实时观看的桌面** — 浏览器始终以**有头模式**运行在虚拟桌面上，默认使用 Wayland([labwc](https://labwc.github.io/))(`DISPLAY_BACKEND=x11` 时为 Xvfb/X11),[Selkies](https://github.com/selkies-project/selkies) 2.x 经 WebSocket/WebCodecs 把画面(含音频)串流到任意浏览器(WebRTC 可选)。自动化过程实时可见、可交互。
* **持久化配置目录** — 通过 bind mount,cookies、登录态、扩展在容器重建后依然保留。
* **支持 HTTPS** — 默认自动生成自签证书,也可挂载自己的证书;已存在的有效证书永远优先复用。
* **合理的默认值** — UTC 时区、`自动` 浏览器语言（跟随调用方 `Accept-Language`，回退到 `en-US`）；时区通过部署变量设置，浏览器语言在 Web 配置页设置。

## 目录

- [镜像里有什么](#镜像里有什么)
- [快速开始](#快速开始)
  - [Docker Compose](#docker-compose)
  - [纯 docker run](#纯-docker-run)
- [端口](#端口)
- [通过 CDP 接入 Playwright](#通过-cdp-接入-playwright)
- [CDP 网关(带登录态的隔离 context)](#cdp-网关带登录态的隔离-context)
- [观看桌面](#观看桌面)
- [登录与 CDP API Key](#登录与-cdp-api-key)
- [配置](#配置)
  - [构建参数](#构建参数)
  - [环境变量](#环境变量)
  - [权限降级(`RUN_USER`)](#权限降级run_user)
  - [时区与语言](#时区与语言)
- [HTTPS](#https)
- [GPU 直通(可选)](#gpu-直通可选)
  - [NVIDIA 与 Wayland](#nvidia-与-wayland)
  - [Wayland 桌面(`DISPLAY_BACKEND=wayland`)](#wayland-桌面display_backendwayland)
- [持久化](#持久化)
- [服务开关、健康检查与重启](#服务开关健康检查与重启)
- [从源码构建](#从源码构建)
- [版本联动脚本](#版本联动脚本)
- [CI/CD 与发布的镜像](#cicd-与发布的镜像)
- [安全注意事项](#安全注意事项)
- [故障排查](#故障排查)
- [参与贡献](#参与贡献)
- [许可证](#许可证)

## 镜像里有什么

| 组件                | 版本                         | 作用                                                              |
| ------------------- | ---------------------------- | ----------------------------------------------------------------- |
| Ubuntu              | 26.04                        | 基础镜像                                                          |
| Node.js             | [钉住的 LTS](Dockerfile)     | 运行 CDP 网关(最新 LTS 主版本)                                    |
| Chrome for Testing  | [钉住的稳定版](Dockerfile)   | 被自动化的浏览器,Google 官方 Stable 通道构建                      |
| Selkies             | [钉住的 release](Dockerfile) | HTML5 远程桌面(Web 客户端、信令、串流)                            |
| nginx               | Ubuntu 软件包                | 统一门面:Web UI(HTTP/HTTPS)+ CDP 端点,支持 WebSocket              |
| labwc               | Ubuntu 软件包                | 无头 Wayland 桌面,默认启用(`DISPLAY_BACKEND=wayland`)             |
| Xvfb                | Selkies 发布包               | 补丁版 XLibre Xvfb（`DISPLAY_BACKEND=x11`：零拷贝 `SELKIES-FRAMEBUFFER` / glamor + DRI3） |
| PulseAudio          | Selkies 发布包               | 音频服务，供串流使用（发布包内置守护进程与模块）                  |

nginx 是唯一的对外门面,且每个代理都支持 WebSocket(CDP 和 Selkies 信令都需要)。nginx 后面的服务不监听任何 TCP 端口,回环地址上也没有:Selkies、控制台、CDP 和鉴权服务分别使用 `/tmp/agentene` 下的 unix socket(`selkies.sock`、`console.sock`、`cdp-gateway.sock`、`auth.sock`),浏览器只通过管道(`--remote-debugging-pipe`)与网关说 CDP —— 浏览器根本没有 DevTools 端口。回环端口从浏览器内部是能访问到的:打开该地址的网页就能绕过 nginx 的登录和网关的检查,直接与监听者通信。

启用 Web 登录时，nginx 会将桌面的 WebSocket 升级请求发送到网关的 `desktop-ws.sock`。会话失效后，网关同时关闭该观看端和 Selkies 的连接。WebRTC 模式下只有信令经过这层代理。桌面 HTTP 请求以及关闭 Web 登录时的串流都由 nginx 直接转发给 Selkies。

## 快速开始

### Docker Compose

需要 Docker Compose v2.24 或更新版本（host 网络 overlay 使用的 `!reset` 标签，旧版本无法解析）。

```bash
git clone https://github.com/agentene/browser.git
cd browser

cp .env.example .env        # 可选 —— 默认值即可直接跑
docker compose up -d --build
```

然后:

* **桌面串流**:<http://localhost:8080/browser/> —— Chromium 窗口实时画面。
* **控制台**:<http://localhost:8080/console/> —— 浏览器管理与设置,关闭桌面串流后也可使用。
* **CDP 端点**:<http://localhost:9222/json/version> —— 供 Playwright 等客户端连接。

常用命令:

```bash
docker compose logs -f            # 跟随日志
docker compose exec browser bash  # 进入容器 shell
docker compose down               # 停止并删除容器(以及 compose 创建的网络)
```

### 纯 docker run

```bash
docker build -t agentene/browser .

docker run -d --name agentene-browser \
  --restart always \
  -e LISTEN_ADDR=0.0.0.0 \
  -p 127.0.0.1:8080:80 \
  -p 127.0.0.1:9222:9222 \
  -v "$PWD/browser:/browser" \
  agentene/browser
```

传给容器的首参数若不是隐式的 `start`,会被直接 exec,例如 `docker run -it agentene/browser bash` 进入 shell。

## 端口

使用 Compose 时,只需在 `.env` 配置三个访问端口;bridge 与 host 模式共用这三个参数:

| 服务 | 变量 | 默认访问端口 |
| --- | --- | --- |
| Web UI(HTTP) | `HTTP_PORT` | `8080` |
| Web UI(HTTPS,可选) | `HTTPS_PORT` | `8443` |
| Chromium CDP | `CDP_PORT` | `9222` |

* **Bridge(默认):** Docker 在宿主机的 `LISTEN_ADDR` 上发布这三个端口,映射到容器的 HTTP / HTTPS / CDP 端口(`80` / `443` / `9222`)。容器内固定监听 `0.0.0.0` 以接收转发;同网络的其他容器仍使用容器端口。
* **[Host 网络](#host-网络compose):** nginx 直接在宿主机的 `LISTEN_ADDR` 上监听配置的访问端口,没有端口映射。切换模式后访问地址保持一致。

`LISTEN_ADDR` 未设置或留空时均为 `127.0.0.1`。需要从其他机器访问时，设为指定的宿主机 IP，或用 `0.0.0.0` 监听所有 IPv4 接口。IPv6 地址可以不带方括号（`::1`），也可以带（`[::1]`）。它必须是不带端口的字面量地址，启动时校验：`1.2.3.4:5`、`[::1]:443` 或格式错误的 IPv4 会让容器启动失败并给出明确报错。

例如,设置 `HTTP_PORT=18080` 后,两种模式都通过 `http://localhost:18080/console/` 访问控制台。HTTPS 默认关闭:bridge 模式用 `compose.https.yaml` 开启并发布端口,host 模式设置 `ENABLE_HTTPS=true` 即可(见 [HTTPS](#https))。

直接使用 `docker run` 时，这三个变量指定服务的监听端口，默认分别为 `80`、`443` 和 `9222`。例如，要在宿主机的 `18080` 端口访问控制台，bridge 模式使用 `-e LISTEN_ADDR=0.0.0.0 -p 127.0.0.1:18080:80`，host 模式使用 `--network host -e HTTP_PORT=18080`。

`PORT_FORWARDS` 可追加监听端口,代理到兄弟容器 —— 见 [Docker 网络(compose)](#docker-网络compose)。

## 通过 CDP 接入 Playwright

镜像把 Chromium 的 DevTools 协议经 nginx 对外暴露,宿主机(或任何可达网络)上的 CDP 客户端都能驱动这个浏览器,本地**无需**安装 Playwright 浏览器。

```bash
npm init -y && npm i playwright
node examples/connect-playwright.mjs https://example.com
```

<details>
<summary>examples/connect-playwright.mjs(核心逻辑)</summary>

```js
import { chromium } from "playwright";

const browser = await chromium.connectOverCDP("http://localhost:9222");
const context = browser.contexts()[0];            // 复用默认 context
const page = context.pages()[0] ?? await context.newPage();

await page.goto("https://example.com");
console.log(await page.title());
await browser.close();  // 只关闭 CDP 会话,不关浏览器
```

</details>

说明:

* 默认 context 使用**持久化配置目录**,登录态和 cookies 在多次运行间保留。
* `curl http://localhost:9222/json/version` 是最快速的健康检查。
* Puppeteer 同样适用:`puppeteer.connect({ browserURL: "http://localhost:9222" })`。它的 `browser.close()` 会发送 CDP `Browser.close`,这会关掉所有客户端共享的主浏览器(容器和网关会继续运行);网关会代为应答,只关闭该客户端自己的连接,效果等同于 `browser.disconnect()`。设置 `CDP_ALLOW_BROWSER_CLOSE=true` 则原样转发。
* 设置了 [CDP API Key](#登录与-cdp-api-key) 之后,通过请求头携带:`chromium.connectOverCDP(url, { headers: { Authorization: "Bearer <key>" } })`(Puppeteer:`connect({ browserURL, headers })`;`examples/connect-playwright.mjs` 读取 `CDP_API_KEY`)。未设置时端点保持开放,与以前一样。
* 网页无法使用 CDP API:凡是带 `Origin` 请求头的 CDP 请求(某个浏览器里网页发起的 WebSocket 握手或 `fetch`,比照 Chromium 的 `--remote-allow-origins` 规则检查)或 `Sec-Fetch-Site` 不是 `none` 的请求,网关一律拒绝(403)—— 网页的请求要么跨站、要么同站、要么(在 DNS rebinding 之后,即某个网站把自己的域名指向这个容器)同源,而同源 GET 连 `Origin` 都不带,只有 `Sec-Fetch-Site` 能把它和客户端请求区分开。因此无论是否设置了 API Key,你(或容器自己的浏览器)打开的任何网站都无法接管浏览器。Playwright、Puppeteer 等 CDP 客户端既不发 `Origin` 也不发 `Sec-Fetch-*`,不受影响;在地址栏打开 `/json/version`(`Sec-Fetch-Site: none`)也不受影响。需要放行某个页面(例如 DevTools 前端 `devtools://devtools`)时,把它的 origin 写进 `CDP_ALLOW_ORIGINS`。少数非浏览器客户端也会发送 `Origin` —— 例如 Python 的 `websocket-client`,除非传入 `suppress_origin=True` —— 它们会收到 403,与 Chromium 111 起自身的行为一致;网关日志里会写明被拒绝的 origin。
* `/json/new` 只接受 `PUT`,与 Chromium 本身一致(`GET` 返回 405),因此一个链接或图片无法打开标签页。
* **本地文件只限于 `CDP_FILE_DIRS`**(默认 `/browser/downloads`,即宿主机上的 `./browser/downloads`)。让浏览器按路径读取文件的 CDP 命令(文件输入框的 `DOM.setFileInputFiles`、拖放、PWA 启动、加载解压的扩展),只有文件位于这些目录之内时才放行,否则拒绝;Playwright 以 buffer 方式上传(`setInputFiles({ name, mimeType, buffer })`)不受影响,客户端本机上的路径也不受影响(它们在容器里本来就不存在)。客户端指定的下载目录如果不在其中(Playwright 的 `connectOverCDP` 会指定客户端本机的临时目录),会被改到第一个目录,浏览器自己的下载也保存在那里。
* **`Target.exposeDevToolsProtocol` 一律拒绝**(不论 `CDP_FILE_DIRS` / `CDP_ALLOW_BROWSER_CLOSE` 如何设置):它会让页面脚本拥有一条直通浏览器的 CDP 通道,上面这些检查都看不到。出于同样的原因,浏览器没有 DevTools 端口(打开该地址的网页就能使用它),网关通过管道驱动浏览器;`/json/*` 由网关基于 CDP 生成(`/json/protocol` 在构建镜像时从浏览器二进制中抓取)。在浏览器里打开的 DevTools 窗口同样拥有这样一条通道 —— `CHROMIUM_ALLOW_DEVTOOLS=false` 可以禁止它们。

## CDP 网关(带登录态的隔离 context)

*隔离*的 CDP 客户端,包括 Playwright 里的 `browser.newContext()`,以及配置了 `"isolated": true` 的 [playwright-cli](https://github.com/microsoft/playwright-cli) session,通常拿到的是一个空白、只存在于内存里的 context,持久化 profile 里的登录态一个都没有。本镜像在 CDP 端口前始终运行一个网关,它会为每个这样的 context 提供**一个独立的浏览器**:一个运行在主 profile 克隆上的独立 Chromium。每个隔离 context 一开始就带着主浏览器的全部登录态,而它做的任何操作都不会影响主浏览器,也不会影响其它隔离 context。

客户端**无需任何改动**,照常连接 `http://localhost:9222`。例如下面这份 playwright-cli 配置会让每个 `-s=<session>` 都得到一个自己的、带登录态的隔离 context:

```json
{ "browser": { "browserName": "chromium", "isolated": true, "cdpEndpoint": "http://localhost:9222" } }
```

> [!TIP]
> Playwright 会给每个新 context 设置默认 1280×720 的 viewport,页面看到的*屏幕*也随之变成 1280×720,和主浏览器的真实屏幕不一致。有风控的网站(电商、银行等)可能把它当成另一台设备,判定登录异常。在 `browser` 里加上 `"contextOptions": { "viewport": null }`,隔离 context 就会和默认 context 一样使用真实窗口尺寸。

工作原理:

* nginx 把 CDP 端口转发给一个小网关(`/usr/local/lib/cdp-gateway/gateway.mjs`)。
* 使用默认 context(`browser.contexts()[0]`)的客户端原样直通到主浏览器,行为不变。
* 客户端新建 context 时,网关自己处理 `Target.createBrowserContext`:
  * 复制 profile,跳过缓存和已打开的标签页(隔离 context 和任何新建 context 一样从零个页面开始)。profile(`/browser/user-data`)与克隆(`/browser/contexts`)同在 `/browser` 挂载上,宿主机为 XFS 或 btrfs 时,复制是 reflink(瞬间完成、写时复制),否则是完整复制。网关日志(`/tmp/cdp-gateway.log`)启动时会写明是哪一种;
  * 在副本上启动一个 Chromium;
  * 再从主浏览器把实时 cookie(含 HttpOnly 和会话 cookie)和主浏览器已打开 origin 的实时 localStorage 补写进去,因为 Chromium 写这两样到磁盘都有延迟;
  * 把这个 context 的流量路由到新浏览器。
  * 整个过程约 0.2–0.3 秒。
* 浏览器进程停止后,context 仍保留自己的 profile。关闭 context 或客户端断开(`playwright-cli -s=… close`)才销毁它:结束进程、删除克隆。下一个 session 会得到全新的克隆,因此总是带着主浏览器当前的登录态。
* 每个隔离 context 继承的是它启动那一刻 profile 里的全部内容(cookie、localStorage、IndexedDB、Service Worker、扩展……)。之后主浏览器的变化不会流入正在运行的隔离 context,隔离 context 里的改动也永远不会流回主浏览器。

CDP 控制台在 **`http://localhost:8080/console/`**,由 Web HTTP/HTTPS 入口提供,跟随内置登录。网关通过 `console.sock` 提供控制台,与独立的 CDP 监听器共享浏览器状态。`CONSOLE_SUBPATH` 控制公开路径前缀;本指南中的控制台 URL 使用默认的 `/console`。主浏览器和每个隔离 context 各占一张卡片:左边是当前 tab 的实时缩略图,标题显示在缩略图底部的半透明横幅里;右边是一个与缩略图等高、可滚动的列表,列出所有打开的 tab,当前 tab 高亮。控制台和侧边栏按唯一 ID 跟踪 Chrome 选中的标签页,即使多个标签页的标题和网址完全相同,高亮也会随切换更新。点列表里的 tab(或缩略图)会让浏览器切换到该 tab,并把窗口提到最前。窗口当前在桌面最前面(也就是 Selkies 画面里看到的)的那个浏览器,卡片会带一圈柔和的辉光,*Show* 按钮的位置换成 *Showing* 标记。卡片实时更新:页面与网关之间保持一条 WebSocket(`/console/ws`),网关只推送变化的部分 —— tab 打开、关闭或改名,当前 tab 切换,新的缩略图(只在有控制台打开时生成;桌面最前面的浏览器最多每 2 秒一张,其他浏览器最多每 20 秒一张)。每张卡片还提供两个操作:

* 「Show」把对应浏览器窗口提到 Selkies 画面最前;已停止的 context 则提供「启动浏览器」;
* 「Delete」强制关闭隔离 context 并断开它的客户端。只有该 context 仍有 CDP 客户端连接时才弹窗确认;主浏览器的「停止」按钮也遵循同一规则。空闲客户端和直接连接标签页的客户端也计入判断。

浏览器有多个窗口时,网关通过一个类型为 `other` 的临时隐藏 CDP 目标读取最近获得焦点的窗口 ID。这个目标不会出现在标签栏中,网关会在观察结束时释放它。

顶部的 **+** 图标按钮（新建浏览器）会复制主浏览器配置，打开带有空白标签页的独立浏览器。它与 CDP 创建的 context 共用 **隔离浏览器运行上限** 上限，关闭控制台不会结束它；删除其卡片会停止浏览器并清理副本。鼠标悬停或键盘聚焦标签行时，行内右侧才显示 **×** 按钮，标签行宽度保持不变（触屏设备始终显示），平时标题使用完整行宽。按钮仅关闭对应标签（包括自动化正在使用的标签）。侧边栏提供相同操作；`CDP_CONSOLE_ACTIONS=false` 会隐藏这两个入口并禁用对应 API。新建、启动浏览器或把窗口切到最前失败时，控制台会显示具体原因（运行名额已满、浏览器未能启动），而不是笼统的错误。

在 Selkies 关闭 context 的最后一个窗口,或关闭最后一个标签时,会清空标签并退出浏览器进程,释放运行名额。context、profile(包括 cookie 和 localStorage)及所属 CDP 连接保留。控制台和侧边栏中的 **关闭中**、**已停止**、**启动中** 只显示状态,不附带标签数量。已停止的卡片提供 **启动浏览器** 按钮,打开的新窗口只含一个空白标签,不恢复已关闭的标签;**正在唤醒** 专用于休眠恢复。CDP 指令也能重新启动同一个 context;`newPage()` 只创建一个新页面。**休眠** 则先保存打开的标签再退出进程,**唤醒** 时恢复。多个窗口只关闭其中一个时,其他窗口继续运行。新建后尚未打开过页面的 context 会保持运行,供客户端完成初始化。若还有额外无痕 context 或无法跨进程保留的活跃 CDP 状态,空浏览器会继续运行。已停止的 profile 保留到删除、客户端断开或容器重启;休眠保留上限只作用于已休眠的 profile。

每个隔离 context 有自己的浏览器边框颜色,与控制台卡片颜色一致,方便在桌面上区分窗口。控制台页面的状态只通过 `/console/ws` WebSocket 获取:连上时先收到一份全量快照,之后只收变化;页面上的操作则是 `/console/api/` 下的普通 HTTP 请求,所有写操作(`POST`/`PATCH`/`DELETE`)都必须带 `X-CDP-Console: 1` 请求头,跨站表单无法发送它。控制台(以及下面的侧边栏)支持英文和简体中文:在默认的 `自动` 语言下跟随观看端浏览器语言(`Accept-Language`),在配置页(标题栏的齿轮按钮)中选择显式语言后,会作为 `browser.language` 保存在服务端,同时用于控制台界面与新启动的浏览器。

点击标题栏的齿轮后，浏览器卡片区域切换为独立配置页，标题栏保留。配置内容可以滚动，底部操作栏固定显示：左侧为红色 **重启**，右侧为 **保存并应用** 和 **取消**。语言、*最新活跃窗口切到最前* 和*AI 操作展示* 都在点击 **保存并应用** 后才生效，不会因此重启容器。点击 **取消**、再次点击齿轮或按 Escape 会返回卡片列表并丢弃这些未保存修改；关闭侧边栏也会丢弃。*访问控制* 中的账号和 API Key 继续通过各自弹窗单独保存，配置页的取消不会撤销弹窗内已经保存的修改。

**重启** 会立即重启整个容器，不弹出确认，也不保存待提交的修改。CDP 客户端会断开，隔离 context 会被清理；主浏览器正常关闭，将配置数据写入磁盘。页面等待网关恢复后自动刷新。此操作依赖 Docker 的重启策略：Compose 已设置 `restart: always`；使用 `docker run` 时需加 `--restart always`（没有重启策略时，容器退出后会保持停止）。`CDP_CONSOLE_RESTART=false` 隐藏按钮并禁用重启 API。`GET /console/api/restart` 返回 `{ "enabled": true|false }`；`POST` 接受重启后返回 HTTP 202 和 `{ "ok": true }`，沿用控制台写操作的 Web 登录校验及 `X-CDP-Console: 1` 请求头。

桌面上新打开的浏览器窗口(例如新隔离 context 的窗口)默认会切到最前,和一般窗口管理器的行为一样。在同一个配置页里关闭 *最新活跃窗口切到最前*,之后新窗口就会开在当前最前窗口的后面,自动化任务不会抢走你正在看的窗口;「Show」仍然可以把任意窗口切到最前。开关只影响之后新打开的窗口,并保存在服务端:控制台的设置存放在 `/browser` 挂载下的 `/browser/settings/settings.json`(按分组组织的 JSON 对象,例如 `{"desktop": {"raiseNewWindows": false}}`),容器重启或重建后依然保留;这些设置没有对应的环境变量,控制台通过 `GET` / `PATCH /console/api/settings` 读取和修改。桌面服务开启时可使用这个开关。Wayland 下由 labwc 在新窗口映射时、画出第一帧之前把它放到底层;X11 下由屏幕跟随进程代替缺失的窗口管理器(Chromium 改为请求它激活窗口,而不是自己置顶),因此不存在事后再切回去的过程。开关开启时，控制台不会去动它刚打开的窗口，由 labwc 自行把该窗口放到最前。

同一个控制台也放在了**实时桌面旁边**:把鼠标移到 Selkies 页面的右边缘,点出现的拉手即可展开(触屏上拉手常显)。拖动侧边栏的左边缘可以调整宽度,最宽为页面宽度的一半或 1000px(取较小者,按浏览器记住),卡片随宽度自适应,空间足够时并排显示。侧边栏提供与 `/console/` 相同的卡片和操作;*Show* 会直接在你正在看的串流里置顶对应窗口。nginx 把侧边栏脚本(`cdp-gateway/panel.js`)注入 Selkies 页面,使用与独立控制台相同的 `/console/api/` 和 `/console/ws` 入口,不依赖 `BROWSER_SUBPATH`。两者都跟随内置登录;WebSocket 还只接受同源页面的连接。Selkies 启用时侧边栏就会出现；关闭 CDP 时提供配置入口。

**看到 AI Agent 在做什么。** CDP 输入(`Input.dispatchMouseEvent`、`Input.dispatchKeyEvent`、`Input.insertText` 等)直接送进页面:串流里能看到页面的反应(悬停样式、点击效果、输入的文字),却看不到指针移动和按键,原生弹出物也跟着桌面自己的指针走(tooltip 出现在桌面指针停留的位置,而不是 Agent 指向的位置)。因此 Selkies 页面会在串流上叠加画出 CDP 客户端的输入(**AI 操作展示**,默认开启):每个 CDP 连接一个彩色指针(`AI #1`、`AI #2`……),每次点击一个圆环(右键为虚线、双击标 `×2`),滚轮显示箭头,左下角一行显示它按下的组合键(`Ctrl+A`、`Enter`)和输入的文字。网关本来就会经手每条发往浏览器的客户端命令,所以客户端和页面都不需要任何改动,也不会往页面里注入任何东西;网关根据窗口位置和页面缩放把视口的 CSS 像素换算到桌面坐标,并把每个标记延迟约一个串流延迟再画,让它和画面同步。
* 在密码、一次性验证码、银行卡字段里(或焦点在 frame 内、无法判断是哪个字段时)输入的文字一律显示为 `••••` 加字数 —— 无论焦点是怎么移过去的，包括客户端用 `fill()` 填入。**AI 操作展示** = `keys` 对所有文字都只显示字数;`off` 关闭叠加层(脚本保留以便在线重新开启，网关停止观察和发送输入)。
* 串流看不到的指针输入(后台标签页、不在最前的窗口)不画指针,改为显示一个徽标说明 Agent 正在哪里操作;它的按键和输入照常显示,卡片上会标出所在标签页:标签页标题,所在浏览器窗口不在前台时加上浏览器名(主浏览器、`context-1` 等),两个标签页同名时再加上网站域名,如 `AI #2 (context-1 › Pull requests)`。
* CDP 控制台(侧边栏和 `/console/`)会在 Agent 正在操作的标签页上加同样编号、同样颜色的 `AI #2` 标记:标签页列表里的那一行和浏览器卡片标题上都有,点卡片上的标记即可切到那个标签页;Agent 最后一次输入后一分钟内保留。
* 只有侧边栏的用户能看到(内置登录;叠加层的 WebSocket 是同源的 `/console/overlay`),**AI 操作展示**统一控制所有观看端，旧的浏览器本地显示开关不再使用。没人观看时没有任何开销;有人观看时,网关对每个要画的页面每秒最多查询一次它在桌面上的位置。
* 哪些内容需要遮蔽、页面位于何处，由网关在隔离的执行环境（isolated world）里向页面本身查询：页面自己的脚本既看不到这个查询，也无法冒充 DOM 作答。
* 局限:客户端仿真了视口(`Emulation.setDeviceMetricsOverride`,例如 Playwright 的 `viewport` 选项 —— 每个新建的 Playwright context 默认都带一个)时，指针画在该视口在窗口里所在的位置，即内容区顶部，并用虚线表示近似;用脚本完成的点击(通过 `Runtime.evaluate` 执行 `element.click()`)不是输入,不会显示。

**主浏览器归网关所有。** 容器监管的常驻服务是网关而不是浏览器:主浏览器由网关作为子进程启动,因此关闭浏览器(关掉它的窗口、点卡片上的 **Stop**、`CDP_ALLOW_BROWSER_CLOSE=true` 时客户端的 `Browser.close`)或浏览器崩溃都不会让容器退出,只会断开它上面没有隔离 context 的 CDP 客户端。容器启动时不启动主浏览器,闲置的容器里完全没有 Chromium 进程。已停止的主浏览器会在以下时机按需启动:

* 有 CDP 客户端用到默认 context 时(`/json/new`、`browser.contexts()[0].newPage()`、任何发往主浏览器页面的命令)。仅仅连接不会启动它:主浏览器停止期间,网关自己应答客户端的握手(`/json/version`、`Browser.getVersion`、`Target.setAutoAttach` 等),等浏览器起来后再把这些设置重放过去,所以客户端无需改动 —— 第一条需要它的命令只是多等浏览器启动的一两秒。只在隔离 context 里工作的客户端(`browser.newContext()`、playwright-cli)完全不会让它运行。需要注意:在它停止时连接的客户端,在自己打开页面之前看不到任何页面(`(await browser.pages())[0]` 为空 —— 请写成 `pages()[0] ?? newPage()`);
* 在 `/console/` 或 Selkies 侧边栏里点主浏览器卡片上的 **Start browser**。

**Stop** 的关闭方式与关窗口相同,cookie 和会话会先保存到 profile。列表类请求(`/json/list`)和控制台都不会启动它,健康检查因此不会唤起已停止的浏览器。

**隔离 context 不依附于主浏览器。** 每个隔离 context 都是独立的浏览器进程,和主浏览器一样是网关的子进程,因此主浏览器关闭(关窗口、**Stop**、崩溃)时,它们以及它们客户端的连接都会继续运行:这类客户端会收到其主浏览器页面已消失的通知(`Target.detachedFromTarget` / `Target.targetDestroyed`,与页面关闭时相同),发往主浏览器的未完成命令会失败,而隔离 context 照常工作。之后如果它再用到默认 context,网关会为它重新启动主浏览器。没有隔离 context 的客户端仍会像以前一样被断开。

主浏览器启动后不会因空闲而自动关闭；可以通过 **Stop**、关闭最后一个窗口或已允许的 CDP 关闭命令结束它。桌面组件(Xvfb 或 labwc、PulseAudio、Selkies)仍然常驻,没有人观看时开销很小。没有浏览器窗口时,串流显示桌面背景:镜像自带的图片(`entrypoint/assets/desktop-background.png`),按原尺寸居中显示在中性灰底上——Wayland 下由 `swaybg` 绘制,X11 下由原生 Cairo/Xlib helper 绘制;它是固定的,不是配置项。

背景的像素存储由图片尺寸决定,4K 和小数输出缩放也不再需要整屏背景位图。Wayland 将一个纯色像素铺满输出,再叠加图片大小的子表面;固定版本的 `swaybg` 应用 [`patches/swaybg-center-surfaces.patch`](patches/swaybg-center-surfaces.patch),并保留带分配检查的 [`memfd` 缓冲区](patches/swaybg-memfd.patch)。X11 使用平铺的 1×1 root pixmap 和图片大小的窗口,鼠标输入可穿透,窗口始终位于浏览器下方;原生 helper 无需常驻 Python PNG 解码器。调整分辨率只重新定位或裁剪图片,不会分配整屏背景位图。背景可在 Docker 默认的 64 MiB `/dev/shm` 下工作;桌面、浏览器和编码器仍需要各自的内存。

**达到上限后的休眠。** **运行容量满时的策略** = `hibernate`(默认)允许保留超过 **隔离浏览器运行上限** 个隔离浏览器。创建或唤醒另一个浏览器前,网关会优先选择没有打开任何 tab 且可休眠的浏览器;如果有多个空浏览器,则选择其中最久未操作的一个。如果没有可休眠的空浏览器,则从所有可休眠的浏览器中按 LRU 选择最久未操作的一个,不按 tab 数量多少排序。网关会正常关闭选中的浏览器,保留其 profile 和标签快照。正在启动、唤醒、尚未退出的浏览器都占运行名额;主浏览器不计入。设为 **运行容量满时的策略** = `reject` 可恢复原先的超额报错行为。

* console 和侧栏分别显示运行与休眠数量、保存的标签以及 **休眠** / **唤醒** 按钮。休眠和唤醒过程中,标签列表保留原有条目与顺序。原生恢复直接打开保存的窗口,不会先新增再关闭一个临时空白标签。点击休眠卡片或标签也会唤醒。console 刷新和缩略图采集不更新活跃时间;LRU 按客户端 CDP 指令和 console 显式操作计算。
* 休眠期间,CDP 连接、context alias 和顶层 Playwright `Page` 对象保持有效。需要浏览器的指令会自动唤醒;`context.pages()` 是本地列表,不会触发唤醒。原来已有标签时,未修改的 playwright-cli `tab-list` 唤醒不会多开空白页,`tab-new`(带或不带 URL)则恰好新增一个标签。`tab-close` 关闭最后一个标签后会停止进程并结束该 Page,刚唤醒时也一样;`tab-new` 会重新启动同一个 context,只创建一个新标签,无需重新 `open`。原本没有标签时,仍遵循 CLI 自动创建默认页面的行为。
* 对于 Chrome 已经加载的子帧，网关会恢复 Playwright 的隔离执行环境。唤醒后第一次用 `playwright-cli tab-select` 选中 Chrome 的“新标签页”，CLI 就能查询背景子帧中的 WebMCP 工具。
* 卡片显示 **正在休眠** 时，需要 Chromium 执行的客户端命令会收到 CDP 错误。进入 **已休眠** 后，对已保存页面发起的新操作可以立即唤醒浏览器。网关在 `/tmp/cdp-gateway.log` 中记录唤醒来源，例如 `waking (console focus)` 或 `waking (CDP Runtime.evaluate)`。
* 页面文档会重新加载:JS 内存、旧 JSHandle/ElementHandle、子 frame 和 worker 的身份不保留。重新加载可能打断正在执行的命令和依赖导航状态的读取。休眠后读取旧响应体、访问旧 JS 句柄、应答已关闭的对话框或旧拦截请求，都会收到协议错误，浏览器保持休眠。恢复过程中产生的新请求仍可正常拦截和应答。网关只重建已识别的 Playwright 辅助对象和声明式配置,不会重放任意业务脚本或输入操作。兼容测试覆盖 CLI 0.1.23 和 0.1.24;发现未识别的辅助对象时,会暂时禁止该浏览器休眠,直到网关更新兼容性。
* 优先使用 Chrome 原生会话恢复。通过临时随机 sessionStorage 键校验标签身份(相同 URL 的标签不会合并),原生恢复成功后删除该键。身份校验会让延迟加载的标签在后台加载,不主动激活它们,以保留 Chrome 在每个窗口中恢复的选中标签;为较慢的启动保留 15 秒身份校验时间。这是轮询预算,并非整个唤醒操作的总超时。无法核对身份、标签无法保存标记,或请求拦截、业务初始化脚本、自定义请求头或 user-agent 必须在导航前安装时,整个浏览器改为按 URL 快照恢复。此兜底保留 profile,不保证标签历史和 sessionStorage。失败原因显示在卡片上,原生恢复失败也会记录在 `/tmp/cdp-gateway.log`;唤醒失败仍保留 profile,供后续重试。
* 存在内部无痕 context、直接 page WebSocket 连接、非 flatten CDP 会话、正在调试/录制或不支持的辅助对象状态时,浏览器不能休眠。没有可休眠候选时,创建或唤醒会返回容量错误。可结束这些会话、关闭其他浏览器或提高上限。
* **休眠浏览器保留上限** = `16` 限制休眠 profile 的**个数,不是磁盘字节数**。超出后永久删除最早休眠项,并断开其所属 CDP 连接;console 创建的浏览器也在范围内。`0` 表示不保留休眠项。客户端断线或 `context.close()` 仍会立即删除所属 profile;console 创建的浏览器在其他情况下保留到手动删除。容器重启会清理全部隔离 profile,包括休眠项。

局限:

* 每个运行中的隔离浏览器通常占几百 MB 内存。休眠以重新启动的延迟和页面内存状态为代价,减少同时运行的进程。
* CDP 协议里不带 session 名,所以一个隔离 context 绑定一个连接。用同一个名字重新打开 playwright-cli session,得到的是新的隔离 context,而不是原来那个。
* 只有一个连接上的*第一个*隔离 context 会获得独立的 profile 克隆浏览器。同一连接上再调用 `browser.newContext()`(包括同时发起的,例如放在 `Promise.all` 里),得到的是该浏览器内部的普通无痕 context,不带登录态;需要另一个带登录态的 context 时请新开一个连接。
* profile 是在主浏览器运行期间复制的。cookie 和已打开站点的 localStorage 会实时补同步(见上文),但其他数据库(IndexedDB、历史记录等)按复制那一刻磁盘上的状态复制,因此主浏览器在复制期间写入的内容可能在克隆里缺失,极少数情况下只写了一半。
* 按 context 设置的 `proxy`(`browser.newContext({ proxy })`,即 CDP 的 `proxyServer` / `proxyBypassList`)会成为该隔离 context 自己的代理:它的浏览器以 `--proxy-server` / `--proxy-bypass-list` 启动(排在 `CHROMIUM_EXTRA_ARGS` 之后,因此优先于那里设置的代理),代理认证照常可用。格式不合法时,创建 context 会失败。其他需要全新 context 才生效的选项不起作用:隔离 context 沿用主浏览器的设置。

## 观看桌面

打开 <http://localhost:8080/browser/>。Selkies 把虚拟显示器画面(含音频)直接串流到浏览器标签页 —— 键盘鼠标输入会送进容器。Chromium 始终使用桌面窗口运行，可以在串流中观看自动化操作。手动浏览时，在侧栏点击 **Start browser**。**浏览器语言**在 Web 配置页选择，启动页交给 Chrome 自带的**设置 → 启动时**管理。

桌面标签页使用 Chrome 图标，标题随控制台语言显示为中文的「浏览器」或英文的「Browser」。

默认启用 Web 登录，首次访问需要创建管理员账号。见[登录与 CDP API Key](#登录与-cdp-api-key)。

### 挂载到子路径

在 `.env` 或 shell 中分别设置桌面和控制台的路径前缀。未设置时由镜像提供默认值;Compose 透传已设置的值,包括空字符串。首尾斜杠可选,也支持多级路径:

```bash
BROWSER_SUBPATH=/tools/browser
CONSOLE_SUBPATH=/tools/console
```

桌面的页面、静态资源、API 和 WebSocket 都在 `/tools/browser/` 下。独立控制台和侧栏共用 `/tools/console/`,其中 `/tools/console/__auth/` 提供统一的登录、账号管理和会话续期。访问不带末尾斜杠的入口时,nginx 会重定向到对应目录地址。

`CONSOLE_SUBPATH` 默认是 `/console`;显式设置为空或 `/` 表示站点根目录。`BROWSER_SUBPATH` 默认是 `/browser`;显式设置为空或 `/` 表示把桌面放在站点根目录。启用 Selkies 时,两个前缀必须不同。允许一个位于另一个之下,但不能覆盖外层应用的 API 或资源路径。一个应用在根目录时,它提供 `/`;否则 `/` 在串流开启时打开桌面,关闭时打开控制台。

外层反向代理必须**原样**转发这两组路径,包含控制台下的 `__auth/`,保留 WebSocket 头,并在终止 TLS 时透传 `X-Forwarded-Proto`。上面的配置可以共用一个代理位置:

```nginx
location /tools/ {
    proxy_pass http://docker-host:8080;   # 不带 URI 部分 -> 路径原样转发
    proxy_http_version 1.1;
    proxy_set_header Host $http_host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_read_timeout 86400s;
}
```

## 登录与 CDP API Key

独立控制台与桌面侧栏共用 Web 登录。`ENABLE_AUTH=true`（默认）时，两者都要求登录。`ENABLE_AUTH=false` 时，两者都直接打开，即使 `auth.json` 中已有账号。重新启用 Web 登录后，原账号仍可使用。

* **首次访问。** 启用 Web 登录且尚未配置账号时，两个页面都会要求创建管理员账号。创建或修改账号时，用户名为 1–32 个字符，密码为 4–32 个字符。旧账号的用户名或密码超出新上限时，仍可使用原凭据登录。旧版中选择过“跳过登录”的部署也会进入初始化。**设置码**可以从容器日志（`docker compose logs browser`）中查看。启用 Web 登录时，每次启动都会生成新的设置码，也可以通过 `AUTH_SETUP_CODE` 指定。脚本初始化可向 `POST <Web 源地址>/console/__auth/api/setup` 发送 `{"code":"…","username":"…","password":"…"}`。
* **登录。** 启用登录后,Web 入口的所有桌面和控制台请求(页面、API、侧边栏及 WebSocket)都需要会话。未登录时，页面会就地提示输入用户名和密码（HTTP 401）。会话是 `HttpOnly`、`SameSite=Lax` 的 cookie,有效期 7 天,并会自动续期:只要还开着任一 web UI 或控制台页面(包括闲置在后台的标签页),它大约每天换一次新 cookie,所以会话要在最后一个页面关闭 6–7 天后才过期。可以同时在任意多个浏览器里登录;桌面和控制台共用 Web 会话。携带该 cookie 的跨源写请求和 WebSocket 会被拒绝(403)。同一地址 15 分钟内密码错误 10 次后,在该时间窗内返回 429。退出登录时服务端也会终止该会话：登出后被复制的 cookie 立即失效（服务端记住已登出的会话，直到它随容器重启）。
* **CDP API Key。** 无论是否启用 Web 登录，只要设置了 Key，CDP 发现接口（`/json/*`）和每次 WebSocket 握手（`/devtools/*`）都要求携带 `Authorization: Bearer <key>` 或 `X-API-Key: <key>`。Key 缺失或错误时返回 HTTP 401，即使请求带有有效的 Web 会话 cookie。未设置 Key 时，CDP 客户端可以直接连接。
* **访问控制。** 打开独立控制台或桌面侧栏中的齿轮。启用 Web 登录时，**登录 → 修改…** 要求输入当前密码、用户名和新密码。保存后，当前登录会话及其标签页保持连接。其他会话的 Selkies 视频、音频和输入连接会立即断开，已打开的桌面、控制台和账号页会在原地址显示登录表单。**CDP API Key → 修改…** 支持手动输入、随机生成、复制或留空移除。启用 Web 登录时，修改 Key 需要当前密码。关闭 Web 登录时，更换或移除已有 Key 需要当前 Key。账号页 `<Web 源地址>/console/__auth/` 提供相同的控件。启用 CDP 时才显示 Key 设置。
* **存储与恢复。** 持久化挂载中的 `/browser/settings/auth.json`（权限 0600）保存密码的加盐 scrypt 哈希、API Key 的 SHA-256 哈希和会话密钥。请在设置时复制 Key。忘记密码时可删除该文件来重置访问权限，这也会移除 CDP API Key 并使所有会话失效。若启用了 Web 登录，下次访问时可使用当前容器的设置码重新初始化。文件无法读取或解析时，CDP 和已启用的 Web 登录会保持锁定，直到修复或删除该文件。

Web 登录作用于桌面和控制台的 Web 监听端口。`PORT_FORWARDS` 转发端口独立于 Web 登录。

内置登录是唯一的访问控制:Selkies 自带的 Basic Auth 和 master token 始终关闭(自 0.1.7 起)。`SELKIES_BASIC_AUTH_PASSWORD`、`SELKIES_ENABLE_BASIC_AUTH`、`SELKIES_MASTER_TOKEN` 以及 `SELKIES_EXTRA_ARGS` 里的 `--enable-basic-auth` / `--master-token` 都会被忽略 —— 原先依赖 Selkies 密码的部署,升级后会改为显示初始化表单。

## 配置

### Web 配置与升级迁移

浏览器、实例容量、桌面和 AI 操作展示偏好统一在 console / panel 的**配置**页修改，保存在挂载目录 `/browser/settings/settings.json`。文件不是 JSON 对象时，会被改名保留为 `settings.json.corrupt-<时间戳>`：默认值生效，配置页会提示（*配置文件*），下一次保存写入全新的文件。每行的设置名称靠左，输入控件沿所在分组的右边缘对齐。点击下拉框内任意位置可展开选项，点击复选框或左侧名称可切换勾选状态。点击**保存并应用**提交草稿，或点击**取消**丢弃草稿。多数设置保存即生效。若变更适用于新启动的浏览器，或需要点击**重启**来重启容器，设置项下方会注明。

| 已移除的环境变量 | Web 配置项 | 默认值 | 生效方式 |
| --- | --- | --- | --- |
| `CHROMIUM_LANG` | 语言（界面与浏览器） | 自动 | 保存后应用于界面及新启动的浏览器进程，无需重启容器 |
| `CDP_CONTEXTS_MAX` | 隔离浏览器运行上限 | `4`（范围 1–100） | 在线；保存时不停止现有运行实例 |
| `CDP_CONTEXTS_OVERFLOW` | 运行容量满时的策略 | `hibernate` | 在线；hibernate / reject |
| `CDP_CONTEXTS_HIBERNATED_MAX` | 休眠浏览器保留上限 | `16`（范围 0–200） | 在线；低于当前数量时先确认删除列表 |
| `CDP_INPUT_OVERLAY` | AI 操作展示（所有观看端） | `text` | 在线；off / keys / text |
| `SCREEN_GEOMETRY` | 后台浏览器分辨率 | `1920 × 1080` | 重启容器；预设为 720p / 1080p / 1440p / 4K，色深固定为 24 |

**迁移已有环境变量配置：** 上表中的旧变量在 `.env`、Compose 或 `docker run -e` 中均不再生效。启动日志会提示迁移，但不会自动导入旧值；请在配置页重新设置。已有页面设置和登录配置保留，未设置的项目采用表中默认值。部署设置仍通过环境变量配置。

自启、启动页、无头模式、渲染策略、空闲关闭、音频启动和分辨率调整开关也已从 Web 配置页删除。旧环境变量 `CHROMIUM_AUTOSTART`、`CHROMIUM_START_URL`、`CHROMIUM_HEADLESS`、`CHROMIUM_GPU`、`CHROMIUM_IDLE_TIMEOUT`、`SELKIES_AUDIO_ON_START`、`SELKIES_ENABLE_RESIZE` 均被忽略。主浏览器按需启动，启动页由 Chrome 自己管理，浏览器始终使用虚拟桌面，渲染自动使用可用硬件并保留软件回退。`CHROMIUM_EXTRA_ARGS` 中的 `--headless` 会被拒绝。

**后台浏览器分辨率**改为单一下拉框，用于容器启动及无人观看时启动浏览器。有观看者时，共享桌面自动跟随观看窗口，页面布局和截图尺寸可能随之改变。自动调整始终开启并锁定，手动分辨率覆盖（包括 `SELKIES_MANUAL_*` 和对应额外参数）不再生效。旧配置中有效的宽高会迁移到新的分辨率设置，原有自定义尺寸保留为已保存选项。废弃设置不再生效，并在下次保存时从文件中清理。

关闭 CDP（`ENABLE_CDP=false`）仍保留独立控制台和 Web 侧栏的语言、桌面配置入口，不启动 Chromium、不开放 CDP。关闭 Selkies 后，HTTP/HTTPS 控制台、登录和虚拟桌面仍然可用，`/` 打开配置的控制台入口；AI 操作展示因没有串流而不可用。音频默认开启，观看端仍可通过 Selkies 的音频按钮关闭或重新开启。

**语言**使用一个下拉框统一控制 console / panel 界面与 Chrome；第一项为**自动**，也是尚未保存语言时的默认选项。自动模式读取发起请求的浏览器的 `Accept-Language` 首项，不向后查找已支持的翻译，也不按质量权重重排。界面目前支持 `en-US` 和 `zh-CN`，其他语言显示英语文案，但 Chrome 仍使用所选语言。每次新建或唤醒浏览器进程时，自动模式均按触发该操作的请求或 CDP 连接解析；请求头缺失、首项为通配符或无效语言时使用 `en-US`。已运行的浏览器保持原语言。保存指定语言后，已打开的控制台同步更新；选择自动时，各观看端分别跟随自己的请求头。已有浏览器语言配置继续保留，旧的本机界面语言偏好不再生效。共享界面翻译集中维护在 [`cdp-gateway/i18n.js`](cdp-gateway/i18n.js)。

升级时，旧版允许但超出新范围的容量上限按对应的最大值生效，下次保存修改时写回配置文件。

休眠浏览器保留上限仅在运行容量满时选择**休眠闲置浏览器**时显示；选择**拒绝新建浏览器**会隐藏该项，并保留其已保存的值。降低休眠保留上限时先显示将删除的实例，确认后才保存并删除；列表变化需要重新确认。其他页面修改配置会触发版本冲突，保留当前草稿供重新核对。写盘失败不应用任何修改；应用失败时页面分别显示已保存和未生效项目。重启会删除全部隔离实例，包括休眠实例。

配置 API：`GET /console/api/settings` 返回 `values`、`effective`、`revision`、`pendingRestart`、`errors`、`capabilities`、`fields` 及当前请求检测到的 `autoLanguage`；`PATCH` 提交 `{ "revision": "<GET 返回的值>", "patch": { "browser": { "language": "zh-CN" } } }`，需要登录会话和 `X-CDP-Console: 1`。版本冲突为 409；清理确认也为 409（`code: confirm_evictions`），包含实例列表和需随重试请求提交的 `confirmation`。两个控制台界面都使用 Web 端口上的此 API。

部署参数通过环境变量配置，运行偏好通过 Web 配置页管理。使用 Compose 时将部署变量写入 `.env`（模板见 [.env.example](.env.example)）。未在 `compose.yaml` 里显式列出的变量也会经 `env_file` 传入容器，包括 Selkies 原生设置，如 `SELKIES_MODE=webrtc` 和 `SELKIES_TURN_URL=...`。

`SELKIES_INTERNAL_PORT`、`CDP_INTERNAL_PORT`、`CDP_GATEWAY_INTERNAL_PORT`、`AUTH_INTERNAL_PORT` 和 `SELKIES_ADDR` 已移除:nginx 后面的服务改用 unix socket,浏览器改用 DevTools 管道(见[镜像里有什么](#镜像里有什么))。仍然设置的值会被忽略,并在容器日志里给出警告。

### 构建参数

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `CHROME_VERSION` | `159.0.8154.112` | [Chrome for Testing](https://googlechromelabs.github.io/chrome-for-testing/) 版本(默认钉 Stable 通道;CfT known-good 列表中的任意版本均可) |
| `NODE_VERSION` | `26` | Node.js 主版本(由 [`update-chrome-node.mjs`](#版本联动脚本) 保持同步) |
| `SELKIES_VERSION` | `2.3.1` | Selkies 上游 release;其 glibc 发布包(内置 `pixelflux`/`pcmflux`/`selkies-rtc` 与 HTML5 Web 客户端的独立 Rust 服务端,以及预编译的摄像头/手柄 interposer)从 GitHub release 下载(见 [`Dockerfile`](Dockerfile)) |
| `TZ` | `UTC` | 容器时区,以 `ENV TZ` 暴露(运行时可覆盖;Compose 不把它作为构建参数转发 —— `.env` 里的 `TZ` 在下次启动时生效，无需重新构建) |

```bash
docker compose build --build-arg CHROME_VERSION=<version>
```

### 环境变量

**服务开关**

| 变量             | 默认值 | 说明                                               |
| ---------------- | ------ | -------------------------------------------------- |
| `ENABLE_SELKIES` | `true` | `true` \| `false` —— `false` = 跳过桌面串流 + 音频，保留 HTTP/HTTPS 控制台和虚拟桌面。其他取值(`1`、`yes`、`on`)会让容器在启动时直接退出 |
| `ENABLE_CDP`     | `true` | `true` \| `false` —— `false` = 跳过 Chromium + 公共 CDP，保留 Web 配置服务(纯远程桌面容器)。其他取值会让容器在启动时直接退出 |
| `CONSOLE_SUBPATH` | `/console` | 控制台及其 API、WebSocket 和共享 `__auth/` 接口的公开路径前缀;首尾斜杠可选,支持多级路径,显式为空表示站点根目录。见[挂载到子路径](#挂载到子路径) |
| `ENABLE_AUTH`    | `true` | 桌面与控制台要求登录。设为 `false` 时两者都可直接进入。两种模式都会校验已配置的 CDP API Key。见[登录与 CDP API Key](#登录与-cdp-api-key) |
| `AUTH_SETUP_CODE` | *(空)* | Web 登录的初始化设置码（至少 8 个可见字符，不含空格）。启用 Web 登录时，留空会在每次启动时随机生成设置码并写入容器日志。脚本初始化时可指定此值。 |

**端口**

`HTTP_PORT`、`HTTPS_PORT` 和 `CDP_PORT` 的默认值与配置示例见[端口](#端口)。

**Web UI / TLS**

| 变量                             | 默认值                                        | 说明                                                                                                                                                             |
| -------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LISTEN_ADDR` | `127.0.0.1` | 访问地址;未设置或为空均为 IPv4 回环。Compose bridge 模式控制宿主机端口绑定(容器内使用 `0.0.0.0`);host 模式与直接 `docker run` 控制 nginx 的所有监听(Web UI、CDP、`PORT_FORWARDS`)。`0.0.0.0` = 所有 IPv4 网卡。必须是不带端口的字面量地址 —— IPv4、裸 IPv6(`::1`)或带方括号(`[::1]`);`1.2.3.4:5`、`[::1]:443` 以及格式错误的 IPv4 会在启动时被拒绝 |
| `ALLOWED_HOSTS`                  | *(空)*                                        | Web UI 与 CDP 端口接受的主机名,逗号分隔(`.example.com` / `*.example.com` = 同时包括其子域名),IP 地址和 `localhost` 始终接受;其他 `Host` 返回 421。用于保护开放的 Web UI / 控制台(`ENABLE_AUTH=false`)免受 DNS rebinding —— 见[安全注意事项](#安全注意事项)。`cafe.de` 这类全十六进制字符的名称也是主机名而非 IPv6 地址:设置了列表时,必须列入才会被接受。空 = 任意主机名 |
| `ENABLE_HTTPS`                   | `false`                                       | `true` \| `false` —— `true` = nginx 同时提供 TLS 的 Web UI;端口发布与证书配置见 [HTTPS](#https)。其他取值会让容器在启动时直接退出                                                                                       |

**额外端口转发**

| 变量            | 默认值 | 说明                                                                                                                                                                                                    |
| --------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT_FORWARDS` | *(空)* | 空格/逗号分隔的 `LISTEN=HOST:PORT` 列表:nginx 额外监听每个 `LISTEN` 端口,反向代理(支持 WebSocket)到 `HOST:PORT` —— 通常是同一 docker 网络里的兄弟容器。每个条目都在启动时校验:目标必须是 `HOST:PORT`(DNS 主机名、IPv4 或 `[IPv6]`,端口 1–65535),监听端口必须是 1–65535 且不带前导零;不合法的条目会让容器带明确错误直接退出,而不是等到 nginx 启动后才失败。详见 [Docker 网络(compose)](#docker-网络compose) |

**Selkies**

默认针对阅读和表单操作调优。全色度能让相邻的彩色笔画保持分明。高分屏建议保持 HiDPI 开启，让远程桌面自动跟随观看窗口。手动设置 `SELKIES_SCALING_DPI` 会锁定缩放比例，CSS 拉伸也可能让文字发虚。曾经连接过的浏览器可能保留了在 Selkies 侧边栏保存的视频设置。

关闭 **Turbo** 后，画面稳定时 Selkies 会停止发送视频帧。光标闪烁、动画和页面更新仍属于画面变化。音频持续静音时会停发 Opus 帧。控制消息、连接保活和带宽探测仍可能产生流量。

| 变量                          | 默认值    | 说明                                                      |
| ----------------------------- | --------- | --------------------------------------------------------- |
| `SELKIES_ENCODER` | `h264enc` | 可选 `h264enc`、`h265enc`、`vp8enc`、`vp9enc`、`av1enc` 和 `jpeg`（仅 WebSocket）。单个值会锁定编码器。用逗号分隔多个值（例如 `h265enc,h264enc`），观看端无法解码首选格式时可切换到下一个选项。 |
| `SELKIES_EXTRA_ARGS`          | *(空)*    | 追加到 `selkies` 的额外 CLI 参数(无论其中写了什么,Selkies 自带的鉴权都保持关闭 —— 见 [登录与 CDP API Key](#登录与-cdp-api-key)) |
| `SELKIES_MODE` | `websockets` | 传输方式可选 `websockets` 或 `webrtc`。WebRTC 需要非回环网络接口来获取 ICE 地址，跨 NAT 时可能需要 STUN/TURN 服务。 |
| `SELKIES_FILE_DIALOGS` | `false` | 设为 `true` 后，观看端可响应远程应用通过桌面门户发起的文件选择和保存请求。容器按需启动独立的 D-Bus 会话。保存到观看端只传输一次文件。如果 Chrome 先创建空文件，观看端会等待 1 秒再取文件。若应用会延迟写入或持续编辑，请选 **会话文件**（Session files）。Chrome 自动下载的文件仍写入配置的下载目录。 |
| `SELKIES_VIDEO_FULLCOLOR` | `true` | 优先使用 4:4:4 全色度。观看端不支持解码时可回退到 4:2:0。Intel/AMD 显卡不支持 H.264 4:4:4 时，Selkies 可能改用 x264 软编。设为 `false` 可保留 VA-API 硬编和可用的零拷贝采集。两种方式下 Chrome 均可继续用 GPU 渲染。 |
| `SELKIES_USE_CPU` | `false` | Selkies 自动选择编码器。设为 `true` 可指定软件编码。 |
| `SELKIES_FRAMERATE` | `30` | 只填 `30` 时，初始帧率为 30 fps，观看端可在 8–240 fps 之间调整。设为 `30,8-120` 时，初始帧率不变，滑块范围缩小到 8–120 fps。 |
| `SELKIES_RATE_CONTROL_MODE` | `crf,cbr` 或 `cbr,crf` | 检测到 GPU 且未指定 CPU 编码时，默认用自适应 CBR。其余情况默认用 CRF（恒定质量）。首项为默认值，单个值会锁定模式。 |
| `SELKIES_VIDEO_BITRATE` | `4000,100-4000` | CBR 初始目标及可调范围，单位 kbps。拥塞控制开启时，范围也约束 x264 等支持限峰的 CRF 编码器。VA-API 的 CRF 不支持限峰。此项不能限制网络总流量。 |
| `SELKIES_VIDEO_CRF` | `26` | CRF 模式的动态画面质量，调高通常可以节省带宽。 |
| `SELKIES_VIDEO_PAINTOVER_CRF` | `15` | 视频静止补画的目标质量，值越小细节越丰富。Wayland 上画面一停，采集就可能随之停止，未必会单独触发补画。 |
| `SELKIES_VIDEO_PAINTOVER_BURST_FRAMES` | `3` | 补画或关键帧后的尾帧数。部分 CBR 编码器会继续发送直到画质稳定。 |
| `SELKIES_PAINT_OVER_JPEG_QUALITY` | `92` | WebSocket 使用 JPEG 编码时的静止补画质量。 |
| `SELKIES_VIDEO_STREAMING_MODE` | `false` | Turbo 会逐帧编码，静止时也持续发送。播放视频或游戏时可在侧边栏开启。 |
| `SELKIES_VIDEO_LOSSLESS_STILL` | `false` | 静止后用无损 PNG 图块补全 4:2:0 画面。请求此功能时全色度默认关闭，Wayland 回读采集还会默认开启 Turbo，以提供发出图块所需的后续帧。X11 共享帧缓冲无需 Turbo。GPU 零拷贝和 XShm 采集无法提供图块。NVIDIA + Wayland 启动时启用此项会切换到回读采集，仍可用 NVENC。运行中仅切换侧边栏开关无法改变采集方式。 |
| `SELKIES_VIDEO_ON_START` | `true` | 会话开始时即推送视频;`false` = 需在侧边栏手动打开 |
| `SELKIES_AUDIO_ENABLED` | `true` | 音频支持;`false` = 彻底关闭音频,麦克风也随之不可用 |
| `SELKIES_MICROPHONE_ENABLED` | `true` | 接受观看端麦克风(作为 PulseAudio 源 `SelkiesVirtualMic` 提供给 Chromium) |
| `SELKIES_MICROPHONE_ON_START` | `false` | `true` = 连接即申请麦克风,`false` = 等侧边栏手动打开,`demand` = 仅在有应用录音时申请 |
| `SELKIES_WEBCAM_ENABLED` | `true` | 接受观看端摄像头(转发到 selkies 的虚拟 V4L2 设备) |
| `SELKIES_WEBCAM_ON_START` | `false` | `true` \| `false` \| `demand`,同 `SELKIES_MICROPHONE_ON_START` |
| `SELKIES_GAMEPAD_ENABLED` | `true` | 游戏手柄支持 |
| `SELKIES_GAMEPAD_ON_START` | `false` | 一开始就轮询观看端手柄;`false` = 需在侧边栏手动打开 |
| `BROWSER_SUBPATH`           | `/browser` | 桌面的 URL 路径前缀,如 `/desk` → `http://host:8080/desk/`;空 = 站点根路径；不能与控制台前缀或资源路径冲突(见[挂载到子路径](#挂载到子路径)) |

可用带宽约为 1–2 Mbps 时，可以在 `.env` 中试用以下设置。自适应 CBR 从 1200 kbps 起步，网络变慢时可以继续降码率。较低的起始码率有助于让停滚时的最后一帧及时送达，同时保留全色度。运行 `docker compose up -d` 重新创建容器。如果观看端保存过其他设置，可用新的浏览器配置文件核对默认值。

```dotenv
SELKIES_RATE_CONTROL_MODE=cbr,crf
SELKIES_FRAMERATE=20,8-24
SELKIES_VIDEO_BITRATE=1200,100-2000
```

**Chromium / CDP**

| 变量                        | 默认值                                                                                              | 说明                                                                                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHROMIUM_EXTRA_ARGS`       | *(空)*                                                                                              | 额外 chromium 参数,如 `--proxy-server=http://host:3128`                                                                                                                           |
| `CHROMIUM_SANDBOX`          | `auto`                                                                                              | Chromium 自身的沙箱(主浏览器和 context 浏览器):`auto` = 浏览器以非特权用户运行(`RUN_USER` 不为 `0`,即默认情况)**且**容器允许创建 user namespace 时开启,否则使用 `--no-sandbox`;`off` = 始终 `--no-sandbox`。见[权限降级(`RUN_USER`)](#权限降级run_user) |
| `CHROMIUM_ALLOW_FILE_URLS`  | `false`                                                                                             | `true` = 浏览器可以打开 `file://` URL。默认禁止(托管策略 `URLBlocklist`),因为网页或 CDP 客户端可以借浏览器读取其用户能读的任何文件 —— 包括登录的会话密钥。按路径指定文件的 CDP 命令由 `CDP_FILE_DIRS` 管 |
| `CHROMIUM_ALLOW_DEVTOOLS`   | `true`                                                                                              | `false` = 浏览器不打开任何 DevTools 窗口(托管策略 `URLBlocklist`:`devtools://*`、`chrome://inspect`)。DevTools 窗口通过一条自己的通道向页面发送 CDP,绕过 CDP 网关的检查,而 CDP 客户端可以打开它(按一个快捷键,或在 `chrome://inspect` 里点一下)—— 不允许 CDP 客户端越过 `CDP_FILE_DIRS` 时设为 `false`。CDP 端点本身不受影响 |
| `CHROME_BIN`                | `/opt/chrome-for-testing/chrome`                                                                   | 每个浏览器(主浏览器和隔离浏览器)运行的可执行文件 —— 默认是镜像安装的 Chrome for Testing。很少改动:用于衍生镜像,或挂载进容器的自行构建。路径不可执行时容器在启动时直接退出 |

**CDP 网关**(见 [CDP 网关](#cdp-网关带登录态的隔离-context))

| 变量                        | 默认值                      | 说明                                                                                                                                    |
| --------------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `CDP_ALLOW_ORIGINS`         | *(空)*                      | 允许使用 CDP API 的网页 origin,逗号分隔(`*` = 任意),与 Chromium 的 `--remote-allow-origins` 相同;空 = 都不允许 —— 见[通过 CDP 接入 Playwright](#通过-cdp-接入-playwright) |
| `CDP_CONSOLE_ACTIONS`       | `true`                      | 允许在控制台和侧边栏新建独立浏览器、关闭单个标签页 |
| `CDP_CONSOLE_RESTART`       | `true`                      | 允许从控制台／侧边栏配置页重启整个容器；需要容器重启策略 |
| `CDP_ALLOW_BROWSER_CLOSE`   | `false`                     | 客户端的 `Browser.close`(Puppeteer 的 `browser.close()`)是否关闭共享的浏览器(容器不会退出,下一个客户端会再把它启动起来);`false` = 只关闭该客户端自己的连接(及其隔离 context),`Browser.crash*` 一律拒绝 |
| `CDP_FILE_DIRS`             | `/browser/downloads`        | CDP 客户端可以指定本地文件的目录(冒号分隔):按路径读取文件的命令(`DOM.setFileInputFiles`、拖放、PWA 启动、`Extensions.loadUnpacked`)读取其他位置的文件一律拒绝(先解析符号链接),不在其中的下载目录会被改到第一个目录。第一个目录同时也是浏览器的下载目录(托管策略 `DownloadDirectory`;启动时创建并交给 `RUN_USER`)。没有这项限制,CDP 客户端可以读取浏览器用户能读的任何文件(登录的 `auth.json`),并往它能写的目录里写入新文件。`*` = 不检查,也不设策略 —— 见[通过 CDP 接入 Playwright](#通过-cdp-接入-playwright) |

**桌面 / 容器**

| 变量                | 默认值         | 说明                                                                                                                                                                                                                 |
| ------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TZ`                | `UTC`          | 容器时区(任意 IANA 时区,如 `Asia/Shanghai`)                                                                                                                                                                          |
| `DISPLAY_BACKEND`   | `wayland`      | [Wayland 桌面](#wayland-桌面display_backendwayland) 使用 labwc，支持 Intel、AMD 和 [NVIDIA](#nvidia-与-wayland) GPU 加速。`x11` 使用 Xvfb 和 picom。 |
| `RUN_USER`          | `browser`      | 桌面栈(Xvfb 或 labwc、picom、PulseAudio、selkies、chromium、CDP 网关、认证服务)与 nginx *worker* 的运行用户 —— 未设置/为空 = `browser`(uid 1001,镜像内置);也可填已存在的用户名或 `uid[:gid]`;`0` = 全部以 root 运行。PID 1 与 nginx master 保持 root。见[权限降级(`RUN_USER`)](#权限降级run_user) |

`XDG_RUNTIME_DIR`、`PULSE_RUNTIME_PATH` 和 `PULSE_SERVER` 是桌面服务的标准环境变量，由镜像自行设置。它们可以被覆盖，但镜像不校验它们，各服务也按镜像自己的取值工作：覆盖它们不受支持，风险自负。

### 权限降级(`RUN_USER`)

默认情况下,桌面栈 —— Xvfb(或 labwc)、picom、PulseAudio、selkies、chromium(以及
CDP 网关和它的 context 浏览器、认证服务),还有 nginx 的 *worker* —— 以镜像内置的非特权
用户 `browser`(uid 1001)运行。`RUN_USER` 可以改用其他用户,或者重新让所有进程以 root 运行:

```bash
# compose(.env)
#RUN_USER=browser      # 默认值(未设置或为空效果相同)
RUN_USER=1000          # 数字 uid[:gid],例如与宿主机上
                       # ./browser 的属主 uid 对齐
RUN_USER=0             # 不降权:所有进程以 root 运行
```

关闭降权时，启动日志会出现 `everything runs as root`。CI 会分别检查默认设置和 `RUN_USER=0` 下实际运行的 Chromium 进程属主。

具体行为:

* 接受已存在的用户名(镜像内置 `browser`,uid 1001)或 `uid[:gid]`;数字 id 缺失的 passwd/group 条目会在启动时合成。`0`(以及 `0:<gid>` 或 `root`)关闭降权 —— 此时下面各条都不适用。
* PID 1 与 nginx **master** 保持 root:nginx 绑定(默认为特权的)监听端口并读取 TLS 密钥,监督进程负责准备浏览器 profile。其余进程经 `setpriv` 以无 capability 状态启动。
* 浏览器 profile(`/browser/user-data`)每次启动都会 `chown` 给该用户 —— 首次迁移较大的 root 属主 profile(例如 0.1.5 之前的版本默认以 root 运行留下的)需要一点时间,之后只是空遍历。
* 运行用户保留自己的补充组(镜像的 `browser` 用户属于 `users`,自定义用户的组关系同理),另外还会加上每个 `/dev/dri` / NVIDIA 节点在宿主机上的 gid,因此 GPU 设备节点保持可用。
* CDP/web 端口保持不变。收益是文件系统/权限隔离 —— 浏览器被攻破后不再能以 root 写文件。
* 如果容器还允许创建 user namespace,**Chromium 沙箱**(`CHROMIUM_SANDBOX=auto`)也会随之开启:Chromium 会把渲染进程限制在独立的 user、PID、network namespace 中,并加上 seccomp-BPF(可在 `chrome://sandbox` 查看)。Docker 默认的 seccomp 配置禁止 user namespace,因此需要一个允许它的配置 —— 例如在 compose override 里写 `security_opt: ["seccomp=unconfined"]`(`docker run` 用 `--security-opt seccomp=unconfined`),代价是容器本身失去 syscall 过滤。入口脚本每次启动都会探测,并在日志里输出 `chromium: sandboxed …` 或没有开启的原因;条件不满足时浏览器继续使用 `--no-sandbox`。Chromium 的 setuid 辅助程序绕不过这个限制(它创建同样的 namespace 也需要 `CAP_SYS_ADMIN`),所以镜像里没有安装它。以 root 运行(`RUN_USER=0`)时 Chromium 根本无法启用沙箱。

### 时区与语言

默认值是对容器友好的 **UTC** 时区与 **自动** 浏览器语言（跟随调用方 `Accept-Language`，回退到 `en-US`）。时区仍通过环境变量设置；浏览器语言请在 Web 配置页的下拉框中选择，保存后对新启动的浏览器进程生效，无需重启容器:

```bash
# docker run
docker run -e TZ=Asia/Shanghai ...

# compose(.env)
TZ=Asia/Shanghai
```

**浏览器语言**下拉框使用“英语 (美国)”“中文 (简体)”等名称，内部保存对应的语言标识。它同时决定浏览器 UI 语言和 `navigator.language` / `Accept-Language`。保存后，新建的隔离浏览器、从休眠中唤醒的浏览器和重新启动的主浏览器都会使用所选语言；正在运行的浏览器保持原语言。网关在每次启动进程前同步该 profile 的语言偏好与进程环境，即使 profile 最初使用其他语言也能生效。

## HTTPS

TLS 在 nginx 终止。只要存在**有效**证书对(自签也算有效;"有效" = 证书与私钥可解析且互相匹配)就会**原样复用**;只有找不到可用证书对时才会生成自签证书 —— 生成到 `./tls` 挂载目录里,因此会持久化并在后续启动中复用。`./tls` 只由 `compose.https.yaml` 挂载,不开 HTTPS 就不会创建 `./tls` 目录。

**方式 A —— 快速(自签):** 在 `.env` 取消一行注释:

```bash
COMPOSE_FILE=compose.yaml:compose.https.yaml
```

一条配置同时发布 `https://localhost:8443` 并开启 HTTPS。

**方式 B —— 使用自己的证书:** 把 `fullchain.pem` + `privkey.pem` 放进宿主机 `./tls` 目录,再用上面的 overlay(或设 `ENABLE_HTTPS=true`)。已存在的有效证书对永远原样复用;损坏的证书对(无法解析、证书与私钥不匹配,或只存在其中一个文件)会让容器带明确错误直接退出,而不是被悄悄替换。加密的私钥同样会被拒绝 —— 容器无法回应口令提示:先解密(`openssl pkey -in privkey.pem -out decrypted.pem`),再把解密后的文件作为 `privkey.pem` 挂载。

bridge 模式下,`ENABLE_HTTPS=true` 但*不*用 overlay = HTTPS 只在 docker 网络内可用(例如挂在另一个反向代理后面),宿主端口不发布。使用 `compose.host.yaml` 时,`ENABLE_HTTPS=true` 会直接在 `HTTPS_PORT` 提供 HTTPS;若要挂载 `./tls` 持久化证书,把 `compose.https.yaml` 放在它前面(端口映射被丢弃,挂载保留)。没有 `./tls` 挂载时,自签证书对只留在容器内,容器重建时会重新生成。

## GPU 直通(可选)

默认全部走软件渲染(SwiftShader):容器在任何机器都能跑,不需要 GPU。想用宿主机的真实 GPU 渲染,在 `.env` 里加一个 opt-in overlay:

```bash
# Intel / AMD —— 直通 /dev/dri:
COMPOSE_FILE=compose.yaml:compose.gpu.yaml

# NVIDIA（需要 NVIDIA 驱动和 NVIDIA Container Toolkit）
COMPOSE_FILE=compose.yaml:compose.gpu-nvidia.yaml
DISPLAY_BACKEND=wayland
# 若优先降低观看端解码 CPU 占用，可取消下一行注释以使用 4:2:0
# SELKIES_VIDEO_FULLCOLOR=false
```

入口脚本在启动时自动探测 GPU。默认的 [Wayland 桌面](#wayland-桌面display_backendwayland) 使用 Chromium 原生的 Wayland/EGL 路径。`DISPLAY_BACKEND=x11` 下，Chromium 使用 `--use-angle=vulkan --enable-features=Vulkan` 加速渲染和显示合成。使用 NVIDIA 时还会启用 `VulkanFromANGLE`，让合成器与 ANGLE 共用 Vulkan 设备，避免导入 DMA-BUF 失败导致 WebGL 上下文无法创建。无硬件或设备故障时可回退到 SwiftShader。

镜像内置了 Intel/AMD 的 Mesa/VA-API 用户态;NVIDIA 的 GL 库无法内置(必须与宿主机驱动版本匹配)—— 由 nvidia container toolkit 在容器启动时注入。验证方式:`docker compose exec browser glxinfo -B` / `vainfo`(Intel/AMD)或 `nvidia-smi`(NVIDIA),再在串流的浏览器里打开 `chrome://gpu`,WebGL 应显示硬件渲染器。[`examples/webgl-renderer-probe.mjs`](examples/webgl-renderer-probe.mjs) 无需任何依赖即可打印 WebGL 渲染器和 `chrome://gpu` 的特性状态:`node examples/webgl-renderer-probe.mjs localhost 9222`(CDP 端点;它不发送 [API Key](#登录与-cdp-api-key),因此只在未设置 API Key 时可用)。

### NVIDIA 与 Wayland

在 `.env` 中选用上面的 NVIDIA 配置，在源码目录执行 `docker compose up -d --build`。混合显卡主机只选 `compose.gpu-nvidia.yaml` 作为显卡覆盖文件。使用 host 网络时请将 `compose.host.yaml` 放在最后。如果还通过 `compose.gpu.yaml` 映射了 Intel/AMD 渲染节点，入口脚本会优先用 Mesa。切换显卡时请移除指向旧显卡的 `SELKIES_ENCODE_DRI` 或 `SELKIES_RENDER_DRI`，让 Selkies 自动跟随合成器。

宿主机需要启用 NVIDIA DRM 模式设置（`nvidia_drm.modeset=1`）。[NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html) 的 CDI 配置要提供 `/dev/nvidiactl`、`/dev/dri/renderD*` 以及与驱动匹配的 EGL/GBM、CUDA、`libnvcuvid` 和 `libnvidia-encode`。更新驱动后请确认 CDI 配置已刷新。

* **渲染**　labwc 使用 GLES，Chrome 使用 Wayland/EGL。Chrome 按驱动能力启用 GPU 合成、光栅化、WebGL 和 WebGPU。若 NVIDIA 合成器启动失败，入口脚本保留 `/tmp/labwc-gpu.log`，再用 pixman 启动。
* **网页视频解码**　启动时以浏览器用户在同一渲染节点上运行 `vainfo`。探测成功后，主浏览器和隔离浏览器通过 [nvidia-vaapi-driver](https://github.com/elFarto/nvidia-vaapi-driver/blob/v0.0.19/README.md#chrome) 使用 NVDEC，低分辨率视频也优先尝试硬解。该路径仍属实验性。探测失败或显卡不支持视频格式时可软解，GPU 渲染仍可用。例如 RTX 2080 Ti 可硬解 H.264、HEVC、VP8 和 VP9，AV1 仍用 CPU。
* **桌面串流**　Selkies 在同一块显卡上用 DMA-BUF 零拷贝采集并交给 NVENC 编码。默认保留 4:4:4 文字清晰度。观看端对 4:4:4 只能软解时，可设置 `SELKIES_VIDEO_FULLCOLOR=false` 改用兼容性更好的 4:2:0。观看端解码取决于本地设备和浏览器。网页自身的 WebRTC 或 WebCodecs 编码不会通过这个 VA-API 驱动使用 NVENC。

连接桌面并播放视频后，检查启动日志和实际负载。

```bash
docker compose logs browser | grep -E 'labwc|NVDEC|Zero-copy capture|Encoder:'
docker compose exec browser nvidia-smi dmon -s u -c 5
```

`chrome://gpu` 可检查硬件渲染。要确认某个视频实际用了硬解，请在 `chrome://media-internals` 查看该播放器的 `kVideoDecoderName`（`VaapiVideoDecoder`）和 `kIsPlatformVideoDecoder`（`true`），并观察上面的 `dec` 和 `enc` 列。`NVDEC available` 只表示探测成功。自定义 `CHROMIUM_EXTRA_ARGS` 中的 `--enable-features` 会覆盖默认值，需保留 `VaapiOnNvidiaGPUs`。排查解码异常时可用 `--disable-accelerated-video-decode` 单独关闭硬解。

在 Ryzen 5 5600G 和 RTX 2080 Ti 上用[硬件测试脚本](.github/tests/lib/nvidia-wayland-smoke.sh)验证了播放和串流。另做了播放性能对比，两种配置均用 NVENC 向观看端推送 1920×1080、24 fps 的 H.264 4:4:4 桌面。每个数值是浏览器容器播放同一本地片段时，三轮各 9 秒的 CPU 占用中位数。100% 代表一个逻辑核。结果会随视频内容和硬件变化。

| Chrome 播放的视频 | SwiftShader、软解和回读采集 | EGL、NVDEC 和 DMA-BUF |
| --- | ---: | ---: |
| H.264 1080p60 | 130.1% | 21.7% |
| H.264 4K60 | 303.9% | 22.8% |
| VP9 720p30 | 55.5% | 17.4% |

### Wayland 桌面(`DISPLAY_BACKEND=wayland`)

默认的 Wayland 桌面在无头合成器兼窗口管理器 [labwc](https://labwc.github.io/) 中运行 Chrome，Selkies 通过 screencopy 采集画面。使用 Intel/AMD 显卡时，默认的 4:4:4 串流可能需要将画面读回内存交给 x264 编码。如果主要观看视频或动画，可以在 `.env` 中使用下面的设置，让画面从 Chromium 到 VA-API 编码器都留在 GPU 上（DMA-BUF 零拷贝）。

```bash
COMPOSE_FILE=compose.yaml:compose.gpu.yaml
SELKIES_VIDEO_FULLCOLOR=false
```

下表是使用硬件编码时整个容器的 CPU 占用。测试使用 AMD 核显（Renoir），分辨率为 1920×1200，浏览器打开带有动画的 baidu.com 首页。

| | `x11` | `wayland` |
| --- | --- | --- |
| 无人观看 | 107% | 17% |
| 有一个 Selkies 观看端连接 | 335%(Xvfb 饱和) | 29% |

与 `x11` 的区别:

* 浏览器窗口由 labwc 最大化,保留标签栏和地址栏,并且始终锁定:只显示关闭按钮,双击/中键标签栏空白处无效,拖动窗口或窗口边缘(包括 Alt+拖动)都无法移动或调整大小,标签栏右键菜单里的「最小化」/「恢复」会在不到一秒内被撤销(负责撤销的监视进程在没有窗口时休眠,空桌面不占 CPU);弹出窗口和右键菜单由合成器原生合成(不需要 picom)。Alt+Tab 切换窗口;CDP 控制台的 *Show* 通过 labwc 把窗口提到最前。
* labwc 自己的 60 Hz 帧时钟驱动浏览器,不论是否有人在看串流;被其他窗口挡住的窗口也照常渲染,所以自动化的行为与 Xvfb 上一致。
* 鼠标指针只由 Selkies 客户端在本地绘制,没有串流延迟(labwc 自己的指针不进入视频画面 —— 否则它会延迟跟随,形成第二个"重影"指针)。指针始终是箭头:screencopy 不携带光标形状,所以不像 `x11` 那样有文本/手形光标。
* Selkies 按浏览器窗口调整分辨率时会动态调整 labwc 的输出，初始尺寸使用 Web 配置页中的 **桌面分辨率**（默认 `1920x1080`）。WebRTC 连接时，观看端会等到初始画面尺寸就绪再同步 DPI，以免两次显示设置互相干扰。
* Chromium 走它原生的 Wayland/EGL 路径,不使用上面的 Vulkan 标志(Chromium 不支持 Wayland 下的 Vulkan)。
* Selkies 通过 wlr-screencopy 采集 labwc(`PIXELFLUX_HOST_CAPTURE=zwlr`,由入口脚本设置)。labwc 也提供更新的 ext-image-copy-capture,pixelflux 会优先用它,但 labwc 无法导入 pixelflux 为它分配的 GPU 缓冲区,挂了 GPU 时串流根本起不来。

未直通 GPU 时，两种桌面都使用软件渲染，CPU 开销相近。CI 的 Wayland 冒烟测试运行在这种环境下。

## 持久化

| 宿主路径(compose)      | 容器路径               | 内容                                                           |
| ---------------------- | ---------------------- | -------------------------------------------------------------- |
| `./browser/user-data`  | `/browser/user-data`   | Chromium 配置:cookies、登录态、扩展、`navigator.language` 偏好 |
| `./browser/settings`   | `/browser/settings`    | 控制台设置(`settings.json`)以及[登录 + CDP API Key](#登录与-cdp-api-key)(`auth.json`) |
| `./browser/contexts`   | `/browser/contexts`    | [CDP 网关](#cdp-网关带登录态的隔离-context)的浏览器 context,各自一份 profile 克隆(每次启动清空) |
| `./browser/downloads`  | `/browser/downloads`   | 浏览器的下载文件,以及 CDP 客户端可以按路径上传的文件(`CDP_FILE_DIRS`) |
| `./tls`                | `/etc/nginx/tls`       | TLS 证书(你自己的,或生成的自签对);仅在使用 `compose.https.yaml` 时挂载 |

`./browser` 是同一个挂载(`BROWSER_DATA_HOST_DIR`,默认 `./browser`),profile 与网关的克隆因此位于同一文件系统:宿主机是 XFS 或 btrfs 时,每个隔离 context 都从 profile 的 reflink 启动,而不是完整复制。两个宿主目录都已 git-ignore;`./tls` 只在使用 HTTPS overlay 时才会创建。配置目录就是浏览器的 `--user-data-dir`,本次运行登录的账号在 `docker compose down && up` 之后依然有效。容器停止时,entrypoint 会先用 CDP `Browser.close` 有序关闭浏览器(与关闭最后一个窗口相同),再向各服务发信号,所以即使是刚刚写入的 cookie 也会落盘;直接发信号会丢掉它们。上一容器遗留的 `Singleton*` 锁文件(Chromium 的运行时产物)会在启动时自动清理。


### Docker 网络(compose)

默认情况下 compose 把容器接入自建的 `<project>_default` 网络。`.env` 里两个变量可以改变这一行为:

```bash
NETWORK_NAME=my-net NETWORK_EXTERNAL=false   # 由 compose 创建并管理 my-net
NETWORK_NAME=existing NETWORK_EXTERNAL=true  # 接入已存在的网络,
                                             # 例如与反向代理栈共享
```

对已存在的网络请使用 `NETWORK_EXTERNAL=true`(旧版 compose 否则会报 incorrect label 错误)。

容器与兄弟容器同网之后,`PORT_FORWARDS` 可以把选定的兄弟服务映射为本容器内的端口 —— 当本容器里的浏览器或脚本期望访问 `http://localhost:<端口>` 时特别有用:

```bash
# .env —— 在本容器内通过 http://localhost:3080 访问容器 web
# 的 GUI(它对网络开放的端口是 80;它的 :3080 只绑在该容器自己的回环上,
# 从外部无法寻址)
PORT_FORWARDS=3080=web:80
# 多条目,空格或逗号分隔:
#PORT_FORWARDS=3080=web:80 6080=onlyoffice-documentserver:80
```

转发由同一个 nginx 前门提供(无额外进程):支持 WebSocket;经容器的 DNS 服务器(compose 网络下即 docker 内嵌 DNS)按请求解析对端 —— 对端容器还没起来时本容器照常启动(对端上线前请求返回 502),对端重建换 IP 后也能自动跟上。入口脚本会检查所有启用的监听端口，包括转发端口，发现冲突就停止启动。Compose 的 bridge 容器内使用 80/443/9222 提供 HTTP、HTTPS 和 CDP，host 模式则使用配置的访问端口。

### Host 网络(compose)

想让浏览器访问宿主机上运行的应用(例如 `http://localhost:3000` 的开发服务),可用 `compose.host.yaml` overlay 让容器直接使用宿主机网络栈(`network_mode: host`):

```bash
# .env —— 组合多个 overlay 时把 compose.host.yaml 放在最后,
# 例如 compose.yaml:compose.gpu.yaml:compose.host.yaml
COMPOSE_FILE=compose.yaml:compose.host.yaml
#LISTEN_ADDR=127.0.0.1  # 默认值;空值相同。0.0.0.0 = 所有 IPv4 网卡
```

该模式下的变化:

* 服务直接监听 `HTTP_PORT`、`HTTPS_PORT` 和 `CDP_PORT`，默认分别为 8080、8443 和 9222。设置 `ENABLE_HTTPS=true` 可启用 HTTPS。要把证书持久化到 `./tls`，将 `compose.https.yaml` 放在 host overlay 前面。
* 只有 nginx 的监听端口占用宿主机端口:nginx 后面的服务都在容器自身文件系统里的 unix socket 上,浏览器也没有 DevTools 端口,因此容器里没有任何东西绕过 nginx(以及 [CDP API Key](#登录与-cdp-api-key))暴露在宿主机回环上。
* `NETWORK_NAME` / `NETWORK_EXTERNAL` 与 `hostname` 不再生效。`PORT_FORWARDS` 仍可用,但通过宿主机的 DNS 解析(容器名无法解析)—— 通常直接让浏览器访问 `localhost:<端口>` 即可。
* 使用 `DISPLAY_BACKEND=x11` 时,若宿主机自己在 `:0` 上跑着 X server,入口脚本会自动换用下一个空闲 display。Xvfb 只监听文件系统 socket,宿主机进程无法接入容器里无认证的 display。

## 服务开关、健康检查与重启

* 容器启动 == 服务启动:入口脚本是一个极简 PID 1 监管器,**任一服务退出即退出**,配合 `--restart always` / `restart: always` 即为自动恢复。
* Compose 共用的健康检查脚本按与启动时相同的规则规范化两个路径前缀。每 30 秒探测 Web 入口的 `<控制台前缀>/api/settings`；启用 Selkies 时同时检查 `<桌面前缀>/`,启用 CDP 时同时检查 CDP 入口的 `/json/list`。使用容器侧监听端口,正常响应或受保护入口的 401 均视为就绪,桌面首页的重定向也视为正常。这些探测不会启动浏览器。直接 `docker run` 没有健康检查(镜像本身未定义)。
* `ENABLE_SELKIES`、`ENABLE_CDP`、`ENABLE_HTTPS` 和 `ENABLE_AUTH` 只接受 `true` 或 `false`。其他取值(`1`、`yes`、`on`)会让容器在启动时直接退出，报错里写明是哪个变量。
* 同时设置 `ENABLE_SELKIES=false` 和 `ENABLE_CDP=false` 是配置错误,会立即失败。
* 日志在容器内 `/tmp/*.log`(`xvfb.log` 或 `labwc.log`、`picom.log`、`desktop-background.log`、`pulseaudio.log`、`session-bus.log`（启用文件对话框时）、`chromium.log`、`cdp-gateway.log`、`nginx/*.log` 等);`docker compose logs` 显示入口脚本自身以及 Selkies、nginx 的输出。`nginx/access.log` 不记录 CDP 端口上的 `/json/*` 请求(CDP 客户端会轮询它们,常常每秒一次)。

## 从源码构建

```bash
docker compose build            # 或:docker build -t agentene/browser .
```

[`Dockerfile`](Dockerfile) 有三个阶段。前两个分别编译桌面背景程序（`swaybg` 和 X11 辅助程序）与 VA-API 到 NVDEC 的驱动。最后一个 stage 是 `ubuntu:26.04` 运行镜像,每一层各管一件事:Node.js(`browser` 用户也在这一层创建)、nginx、桌面栈及 Selkies 的运行时依赖(picom、labwc、`libpulse0`、Mesa / VA-API / Vulkan 用户态)、钉住版本的 Selkies 发布包(编译内置 `pixelflux`/`pcmflux` 与 Web 客户端的独立 Rust `selkies` 可执行文件、带 glamor/DRI3 与 `SELKIES-FRAMEBUFFER` 的补丁版 XLibre `Xvfb`、随包携带的 PulseAudio 与 `libpulse`/glvnd、NVIDIA X11 EGL 平台库以及预编译的摄像头/手柄 `LD_PRELOAD` interposer)、CDP 网关的 npm 依赖(按 lockfile `npm ci`)、Chrome for Testing 及其系统依赖和字体,最后是各服务的源码和监管脚本(`COPY` 层)。Chrome 直接从 Chrome for Testing 官方存储桶下载(不经过 Playwright);Selkies 从其 GitHub release 下载。

Chrome 层刻意排在所有大层之后：`CHROME_VERSION` 是唯一每天都会变的钉版，升级时只重建这一层 —— Node、nginx、Selkies 和 npm 依赖都不动。

各项下载分别用什么校验(构建参数见上面的表格):

* 构建时校验 `nvidia-vaapi-driver` 源码包的 SHA-256，并确认驱动链接了 H.264 和 VP9 所需的 GStreamer 解析库。针对 Chromium 的补丁处理了 [DMA-BUF 同步](patches/nvidia-vaapi-sync.patch)、[H.264 长期参考帧索引](patches/nvidia-vaapi-h264.patch)和 [VP8 分片偏移](patches/nvidia-vaapi-vp8.patch)。
* 构建时会检查动态库解析（`ldd` / `ldconfig`）、`selkies --version` 与 `SELKIES_VERSION` 精确匹配、内置 Web 客户端、补丁版 XLibre `Xvfb`（`-glamor` 与多 CRTC 支持）、PulseAudio 及其模块，以及发布包内的 D-Bus 会话守护进程。
* `chrome.zip` 在构建期检查压缩包自带的 CRC、`chrome --version` 输出的正好是 `CHROME_VERSION`，以及启动后的构建在 `/json/version` 里报告同一版本。

`docker build --check .` 通过,无警告。

## 版本联动脚本

[`update-chrome-node.mjs`](update-chrome-node.mjs) 基于实时元数据([Chrome for Testing 版本源](https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json)的 Stable 通道 + Node.js 发布索引中最新的 LTS 主版本)统一重钉 `Dockerfile`、`compose.yaml` 以及两个 README 构建参数默认值表格中的 Chrome 与 Node 版本。Chrome 版本必须提供 `linux64` 构建:

```bash
node update-chrome-node.mjs                  # 钉到最新的 Stable Chrome for Testing
node update-chrome-node.mjs <version>        # 钉到指定的 known-good 版本
node update-chrome-node.mjs --check          # 偏差检查:有偏差则退出码 1,不改任何文件
node update-chrome-node.mjs --node 22        # 强制指定 Node 主版本,而不是最新 LTS
```

## CI/CD 与发布的镜像

[![ci](https://github.com/agentene/browser/actions/workflows/ci.yaml/badge.svg)](https://github.com/agentene/browser/actions/workflows/ci.yaml)

每个 pull request 以及每次推送到 `main` 或 `dev` 都会运行相同的 `lint` 和 `verify` 作业。`lint` 运行静态检查（hadolint、`docker build --check`、shellcheck、`node --check`、`py_compile`）和单元测试，Node 版本是镜像钉住的主版本。随后，`verify` 构建 `linux/amd64` 镜像，再用该镜像对 CDP 端点、Web UI、CDP 网关以及 Wayland 和 X11 桌面运行冒烟测试。推送到 `dev` 的流水线在 `verify` 后结束。[CI 工作流](.github/workflows/ci.yaml)

关窗测试会检查隔离浏览器进程是否退出、配置目录是否保留。如果 `wlrctl` 在关闭 Wayland 窗口时收到 `SIGSEGV`，测试还会检查目标窗口是否已从合成器的窗口列表中消失。在桌面缩放测试前后，CI 都会通过 Selkies 的 Unix 套接字访问 `/browser/`，确认桌面仍可用。

`verify` 作业严格保持只读权限（`contents: read`）：仅在本地构建并加载镜像、跑完全部冒烟测试，并写入 BuildKit GitHub Actions 缓存。只有 `publish` 作业拥有 `packages: write`，直接复用该热缓存推送下面的发布标签，不在 GHCR 中残留临时验证标签。

只有 `main` 会发布版本 —— `dev` 与特性分支只做测试。合入 `main` 的变更构成一次发布时(见下文),同一次 CI 运行会发布 `linux/amd64` 镜像(Dockerfile 只支持这一种架构);只有改了 `VERSION` 的发布才打 git 标签:

* **GHCR**:`ghcr.io/agentene/browser`(使用内置 `GITHUB_TOKEN`)
* **Docker Hub**:`agentene/browser`(与 GHCR 同为 `<owner>/<repo>` 路径;需要仓库 secrets `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN`,且该账号有权推送到此命名空间;未配置则跳过。Docker Hub 登录失败只是一条警告 —— GHCR 照常发布)

版本规则:项目自身版本 `X.Y.Z`(semver)记录在 [`VERSION`](VERSION) 文件中,手动升级。发布分两类:

* **代码版本 `v<X.Y.Z>`**(例如 `v0.1.0`)—— `VERSION` 的变更合入 `main` 时打出的 git 标签(通常是 `dev` → `main` 的合并)。镜像内置该提交上钉住的 Chrome for Testing。
* **Chrome 版本**(例如镜像标签 `0.1.0-150.0.7871.100`)—— 每日 Chrome 升级,**合入时不打 git 标签**;`X.Y.Z` 不变,镜像标签后缀记录同一份代码重新构建所用的 Chrome。

两者发布相同的镜像标签(Chrome 版本发布的唯一产物就是这些镜像标签):

| 镜像标签 | 示例 | 含义 |
| --- | --- | --- |
| `<X.Y.Z>-<chrome 版本>` | `0.1.0-150.0.7871.100` | 精确构建:项目版本 + 该提交钉住的 Chrome for Testing —— 需要可复现部署时钉这个 |
| `<X.Y.Z>` | `0.1.0` | 该项目版本下最新的构建(随每次 Chrome 升级移动) |
| `latest` | | 最新发布 |

浮动标签 `<X.Y.Z>` 和 `latest` 只在提交位于 `main` 最前端时才移动：各发布作业一次只跑一个，重跑旧运行或在旧提交上手动运行时只推不可变标签，因此 `latest` 永远不会退回旧代码。

合入 `main` 时既没改 `VERSION` 也没改 Chrome 版本,则不发布任何版本(运行中会留下 notice)—— 所以请在 `dev` 上先升级 `VERSION` 再合并。`publish` job 会拒绝既不是所在提交的 `v<VERSION>`、也不是 `v<VERSION>-<chrome 版本>` 的 git 标签,以及所在提交不在 `main` 上的标签。发布版本不推 `sha-<短哈希>` 标签;只有在 `main` 上手动运行 workflow(无标签)时才推,且只推这一个。

各 workflow 把用到的每个 GitHub Action 都钉到 commit SHA;由 [Dependabot](.github/dependabot.yaml) 保持更新(每周一次;它的 PR 以 `dev` 为目标，因此每次升级合并前都会跑 CI)。

### 上游版本自动更新

[`chrome-update.yaml`](.github/workflows/chrome-update.yaml) 每天定时(也支持手动触发)监视 Chrome for Testing 版本源中新的 Stable 版本,并驱动整个闭环:

1. `update-chrome-node.mjs` 重新钉住仓库中的 Chrome 与 Node 版本;
2. 自动开启一个包含变更 diff 的 bump PR;
3. `ci.yaml` 在该 PR 上运行(lint + 完整构建 + 冒烟测试);
4. CI 全绿后 PR 以 squash 方式自动合并;
5. 同一次运行中的 `publish` job 复用 `verify` 的热缓存发布镜像 → 以 `<X.Y.Z>-<chrome 版本>` 发布到 GHCR / Docker Hub(Chrome 升级不打 git 标签);
6. `ci.yaml` 中的 `cleanup-update-branch` job 删除已合并的 `chore/chrome-update` 分支(若新一轮 bump 已复用该分支则保留);

合入 main 的 `VERSION` 变更仍由 `release-tag` job 打成代码版本标签 `v<X.Y.Z>`(一次合并同时改了 `VERSION` 和 Chrome 版本时,以代码版本为准)。每个 git 标签只发布一次:标签已存在于另一个提交上时 job 跳过并给出警告 —— 要再次发布代码改动,请升级 `VERSION`。如果是某次发布运行的重跑(标签已指向本提交),则会再次触发发布，镜像不会被静默漏发。

要实现全自动,需一次性配置:

* **仓库 secret `CHROME_UPDATE_TOKEN`** —— 经典 PAT(需 `repo` 权限)或 fine-grained PAT(需 *Contents* + *Pull requests* 读写)。需要它是因为 GitHub 对用内置 `GITHUB_TOKEN` 创建的 PR 绝不触发 `on: pull_request`(bump PR 将没有 CI 检查)。不配置该 secret 时 bump PR 照常开启、等待人工合并(关闭再重开该 PR 可强制触发 CI)。发布不依赖它:它就在合并本身的 CI 运行中完成。
* **Settings → General → Pull Requests → "Allow auto-merge"** 打开,PR 才能在检查通过后自行合并。

不配置 secret 时流程仍然完整,只是加了人工闸门:PR 照常开启,你验证后手动合并,发布随后自动完成。手动推送的 git 标签只要是 `main` 上某个提交的 `v<VERSION>` 或 `v<VERSION>-<chrome 版本>` 也会发布;手动改 Chrome 版本或 `VERSION` 合入 main 也会同样自动发布(仅 `VERSION` 变更时打 git 标签)。

## 安全注意事项

* **在设置 [CDP API Key](#登录与-cdp-api-key) 之前,CDP 端点是开放的。** 没有 key 时,一次 TCP 连接即获得完整的浏览器控制权。即使设置了 key,也请只把 `9222` 发布到 localhost 或可信网络(或放在 TLS 后面:key 在请求头里传输,纯 HTTP 下是明文)。Compose 在 bridge 与 [host 网络](#host-网络compose)下都默认使用 `LISTEN_ADDR=127.0.0.1`,空值也使用此地址;只有显式选择其他地址才允许外部访问。
* **CDP 网关的隔离 context 继承你真实的登录态。** 每个隔离客户端一开始就登录着主浏览器登录过的所有网站。这正是该功能的目的,也是风险所在:只把 CDP 端点交给你愿意托付这些账号的自动化程序。`/console/` 控制台及其 API 跟随[内置登录](#登录与-cdp-api-key)(`ENABLE_AUTH=false` 时开放)。侧边栏使用同一套控制台 API 和登录会话。
* **首次启动后请立即设置登录。** 初始化表单需要容器日志里的设置码,看不到日志的访问者无法占用这个浏览器;但在设置 key 之前 CDP API 仍是开放的。设置 `ENABLE_AUTH=false` 后，任何能访问 web UI 的人都能使用它 —— 而且借助 DNS rebinding(某个网站把自己的域名指向这个容器),该网络里任何用户打开的网页也能使用它:把 `ALLOWED_HOSTS` 设为你访问它所用的主机名即可堵住(IP 地址和 `localhost` 始终可用)。CDP API 本身不受影响(网页能发出的请求它都会拒绝:带 `Origin` 的一律拒,`Sec-Fetch-Site` 不是 `none` 的也拒,DNS rebinding 后的同源 GET 同样包括在内)。web UI 离开可信网络时请同时启用 HTTPS(纯 HTTP 会以明文传输密码和会话 cookie)。
* **网页无法访问 CDP API。** 带 `Origin` 请求头的请求除非 `CDP_ALLOW_ORIGINS` 列出了该 origin,否则一律拒绝;`Sec-Fetch-Site` 不是 `none` 的请求(DNS rebinding 后的同源 GET 也在内)则无条件拒绝。nginx 后面没有任何东西在网页能打开的 TCP 端口上(unix socket,以及用 DevTools 管道代替 DevTools 端口),所以网页 —— 任何浏览器里的,包括容器自己的浏览器 —— 只能经由 nginx 访问这些服务。
* **CDP 客户端只能接触 `CDP_FILE_DIRS` 里的本地文件。** 浏览器以容器用户的身份运行,否则 CDP 客户端可以借它读取该用户能读的任何文件 —— 其中包括 `/browser/settings/auth.json`(给登录会话签名的密钥) —— 还能往它能写的目录里写入新文件(在完成初始化之前写入一个新的 `auth.json` 就能占用登录)。防线有:浏览器里禁止 `file://` URL(`CHROMIUM_ALLOW_FILE_URLS=false`);网关把 CDP 命令里出现的所有路径(文件输入框、拖放、下载目录等)限制在 `CDP_FILE_DIRS` 之内;没有任何 CDP 通道能绕过网关(没有 DevTools 端口,`Target.exposeDevToolsProtocol` 被拒绝)。DevTools 窗口是这样一条通道,除非设置 `CHROMIUM_ALLOW_DEVTOOLS=false`:CDP 客户端不应接触这些文件时请设置它。只有在每个 CDP 客户端都可以读取这些文件时才放宽其他各项。即使会话被盗用,修改登录或 API Key 也需要当前密码。
* 默认情况下 Chromium 以 `--no-sandbox` 运行(Docker 默认的 seccomp 配置禁止它所需的 user namespace —— 容器化 Chrome 的常见情况;以 root 运行,即 `RUN_USER=0` 时,则根本无法启用沙箱)。允许 user namespace 即可启用它的沙箱(`CHROMIUM_SANDBOX`,见[权限降级(`RUN_USER`)](#权限降级run_user));无论哪种情况,都请把容器当作"暴露一个浏览器"来对待,放在专用的用户/VM 里。
* 生成的 TLS 密钥是自签的 —— 浏览器会告警,属预期;对公网服务请换用正式证书。
* PID 1 与 nginx master 以 **root** 运行(入口脚本默认需绑定 80/443 特权端口并准备 profile);桌面栈与 nginx worker 默认以非特权用户 `browser` 运行(`RUN_USER`,见[权限降级(`RUN_USER`)](#权限降级run_user);`RUN_USER=0` 则它们也以 root 运行)。`--security-opt=no-new-privileges` 可直接使用。单独加 `--cap-drop=ALL` 会导致容器无法启动(入口脚本与 nginx 仍需 chown、切换 uid、绑定 80 端口),需加回启动所需的能力:

  ```bash
  docker run --cap-drop=ALL --security-opt=no-new-privileges \
    --cap-add=CHOWN --cap-add=SETUID --cap-add=SETGID --cap-add=NET_BIND_SERVICE \
    --cap-add=FOWNER --cap-add=DAC_OVERRIDE --cap-add=KILL \
    ...   # RUN_USER=0 时不需要最后这三项
  ```

## 故障排查

| 现象                                           | 处理                                                                                                                                                                                                                    |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 容器一启动就退出，日志里有一行点名某个变量的 `ERROR:` | 该变量的取值镜像不接受，例如 `ENABLE_…=1`、`LISTEN_ADDR=1.2.3.4:5` 或格式不对的 `PORT_FORWARDS` 条目。这一行会写明接受什么 —— 见[配置](#环境变量);用 Compose 时 `docker compose logs browser` 可以看到。 |
| `curl :9222/json/version` 失败                 | `docker compose logs`;查看容器内 `/tmp/chromium.log`。端口被占?改 `CDP_PORT`。                                                                                                                                          |
| 使用 host 网络时容器反复重启 | 查看 `docker compose logs` 或 `/tmp/nginx/error.log`，找到已被占用的端口，然后将对应的 `HTTP_PORT`、`HTTPS_PORT` 或 `CDP_PORT` 改为空闲端口。 |
| 桌面或控制台打不开                                  | 查看 `/tmp/nginx/error.log` 和 `/tmp/cdp-gateway.log`。桌面串流需要 `ENABLE_SELKIES=true`,控制台 `/console/` 独立可用。                                                                                                     |
| 串流里看不到浏览器窗口                         | 主浏览器按需启动；点击 **Start browser**，或检查隔离浏览器是否已休眠，并用 **Show** 切到目标窗口。                                                                                                                                                          |
| 隔离 session 报错 `CDP context limit reached`  | 当前为 `reject` 模式,或所有运行浏览器均暂不可休眠。查看卡片原因、关闭空闲 session,或提高 **隔离浏览器运行上限**。网关日志在 `/tmp/cdp-gateway.log`,各 context 的 Chromium 日志在 `$CDP_CONTEXTS_DIR/<context>/chromium.log`(仅在 context 存活期间存在:目录随 context 一起删除,启动失败时也一样 —— 此时原因见网关日志)。     |
| 重启后提示 profile "in use by another process" | 正常情况会自动清理;仍出现就 `rm browser/user-data/Singleton*`。                                                                                                                                                          |
| 旧配置目录语言未生效                           | 在 Web 配置页选择并保存**浏览器语言**，随后重新启动目标浏览器；无需重启容器。                                                                                                                                           |
| HTTPS 报错 | 证书对损坏或不完整时会快速失败 —— 修复或删除 `tls/fullchain.pem` + `tls/privkey.pem`(删掉后重新生成自签对)。加密的私钥同样会被拒绝：请挂载解密后的私钥。 |

## 参与贡献

见 [CONTRIBUTING.md](CONTRIBUTING.md)。欢迎提 issue 和 PR —— 修 bug、完善文档、以及论证充分的特性新增都欢迎。

## 许可证

[MIT](LICENSE) —— 镜像中另行打包了 Chromium、Selkies、nginx 等第三方软件,它们遵循各自的许可证。
