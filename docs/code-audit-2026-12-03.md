# 代码审查清单 — 2026-12-03

> **性质**：时间点快照。行号对应 `dev` 分支 `1a8618a`（在 [code-audit-2026-11-26.md](code-audit-2026-11-26.md) 修复提交 `58e33e8` / `1a8618a` 之后），后续提交后可能漂移。
>
> **基线**：本地单测与静态校验全部通过（`cdp-gateway` 231/231、`auth-server` 36/36、`update-chrome-node` 4/4、`compose-paths/ports` & `listen-address` 全过、`node --check` 全部通过）。
>
> **方法**：按 5 个子域（Entrypoint/构建、CDP 网关核心、隔离上下文/休眠/设置、认证服务/覆盖层/控制台前端、CI/测试/脚本/文档）并行通读全部源码，**所有 P0/P1 及核心 P2 项均已回到源码逐条核实**，不含 11-26 审查中已修复项。

## 概览

| 优先级 | 数量 | 核心主题 |
| --- | --- | --- |
| **P0（高危安全与隔离）** | 5 | 容器内 `RUN_USER → root` 提权；GPU 透传赋予进程 GID `0`；公网 Web 端口暴露 `/check/cdp` 且无限流；`scrypt` 异步限流竞态；输入覆盖层密码明文泄露（TOCTOU + 闭源 Shadow DOM / XHTML） |
| **P1（严重缺陷与可靠性）** | 7 | `dev → main` 合并将误触发假 Chrome 发版；`chrome-update` 仍缺失败告警；`publish` 二次构建可能发布未测镜像；`supervisor` 无效 `wait -n -t` 与关停僵等；`CdpPipe.connect` 早关漏锁 `relays`/挂死 `Mux`；休眠/唤醒状态机 4 处高危缺陷（含可崩容器的 `s.frameId` 空指针）；`console-live` 未捕获异常致订阅永久失步 |
| **P2（中危加固与边界缺陷）** | 22 | `file-access` 悬空软链绕过；登出吊销重启失效；`sameOrigin` 跨协议/默认端口问题；`ALLOWED_HOSTS`/`PORT_FORWARDS` 校验缺口；`Mux` 路由与 ID 冲突；`ContextSession`/`Profile` 边界；前端中文重置/按钮卡死/WS 死循环；CI 超时/断言失效/文档矛盾 |
| **P3（性能优化与工程卫生）** | 12 | 控制台每帧重渲染设置表单、Wayland 无浏览器时持续 spawn `wlrctl`、CI 16 分钟串行冒烟矩阵化、静态资源/协议缓存、控制台 WS 载荷上限、代码拆分与清理 |

---

## 修复状态（同日分 4 批落地于 `dev`）

全部可本地验证的 P0/P1/P2 项与绝大部分 P3 项已按批次修复并通过全量单测与静态检查（`cdp-gateway` **233/233**、`auth-server` **39/39**、`update-chrome-node` **5/5**、`compose-paths/ports` & `listen-address` 全过、`bash -n` / `node --check` / Python 语法编译全过；因本地无 Docker 守护进程，镜像构建及容器内 `hadolint` / `shellcheck` / 冒烟测试留待 CI 执行）：

| 批次 | 提交 | 覆盖项 | 备注 |
| --- | --- | --- | --- |
| 第 1 批（安全加固） | `28ee743` | P0 #1–#4，P2 #13、#15、#16 | `chown -h` 与符号链接防御、GPU 附加组跳过 GID `0`/`0666`、封堵 `/__auth/check/*` 与 `/check/cdp` 限流、`scrypt` 异步 `acquire()` 并发槽位、悬空软链校验、`sameOrigin` 协议/端口规范化、socket 目录权限收紧 |
| 第 2 批（网关/覆盖层/监管/启动） | `da049f4` | P0 #5，P1 #9–#12，P2 #17–#22、#30 | 输入覆盖层 `setInputGate` + `writeQueue` 消除密码 TOCTOU、闭源 Shadow DOM 启发式与 Wayland Scale、移除无效 `wait -n -t` 与僵尸进程清理、`CdpPipe`/`ContextSession`/`console-live`/`screencast` 生命周期加固、`ALLOWED_HOSTS`/`PORT_FORWARDS` 校验、内部 socket 健康检查、服务存活感知等待、Dockerfile `curl --retry` |
| 第 3 批（CI/发版/Mux/吊销/UI） | `50f2ae2` | P1 #6–#8，P2 #14、#23–#29、#31 | `release-tag` 改用 `git show` 精确比对 `CHROME_VERSION`、`chrome-update` PR 检查与单 issue 告警、BuildKit 缓存按分支隔离并去冗余 `cache-to`、登出吊销持久化与重验、`Mux`/`ContextSession`/`Profile`/`StorageSync`/`MainBrowser` 边界修复、优雅停机、前端语言/断线重连/按钮状态修复 |
| 第 4 批（性能/测试/卫生/文档） | 本提交 | P2 #32–#34，P3 各项 | 控制台去重渲染与 JSON 序列化缓存、Wayland `wlrctl` 过滤与 250ms 缓存、静态资源与 `/json/protocol` 内存缓存、控制台 WS `maxPayload: 4096`、`targetAddress` 并行探测、`overlay.js` 码点切片与清理、键盘无障碍、`browser.language` 规范化、单测去抖动与清理、CI 冒烟补充与超时保护、`update-chrome-node.mjs` / `examples/` 加固、双语文档与规范对齐 |

> 未在本次改动的纯 CI 编排项：#8 的镜像 tar 跨 job 传递（需引入 SHA 锁定的 `actions/upload-artifact`）与 P3 的 `verify` 冒烟矩阵拆分，可在后续 CI 专项中配合真实运行结果调整。

---

## P0 — 高危安全与隔离边界（5 项）

### 1. 容器内本地提权（`RUN_USER` → `root` PID 1）：符号链接穿透 `chown` 与重启期 root 覆盖写
- **位置**：[common.sh](../entrypoint/lib/common.sh#L43-L52)、[settings.sh](../entrypoint/lib/settings.sh#L48-L51)、[auth.sh](../entrypoint/lib/auth.sh#L28-L30)、[chromium.sh](../entrypoint/lib/chromium.sh#L120)、[chromium.sh](../entrypoint/lib/chromium.sh#L263-L273)、[display-wayland.sh](../entrypoint/lib/display-wayland.sh#L53-L82)、[nginx.sh](../entrypoint/lib/nginx.sh#L207-L224)
- **问题**：
  - 默认 Docker seccomp 下 Chromium 回退到 `--no-sandbox`，以 `RUN_USER=browser`（uid 1001）运行；`/browser/settings`（非 sticky 目录）以及 `/tmp/labwc`、`/tmp/chromium-config`、`/tmp/nginx` 均归 `RUN_USER` 所有且在 `docker restart` / 控制台重启后保留。
  - `give_to_run_user` 调用 `chown "${opts[@]}" "${RUN_UID}:${RUN_GID}" "$@"` **缺少 `-h`（`--no-dereference`）**。若被攻陷的浏览器进程将 `/browser/settings/auth.json` 或 `settings.json` 替换为指向 `/usr/local/bin/docker-entrypoint.sh`（或 TLS 私钥）的符号链接并触发重启，PID 1（`root`）启动时会把目标 root 文件 `chown` 给 `RUN_USER`，下一次重启即可获得容器内 `root` 执行权限。
  - 同理，`/tmp/labwc/rc-raise-new-windows-*.xml`、`/tmp/chromium-config/glib-2.0/settings/keyfile`、`/tmp/nginx/nginx.conf` 被替换为符号链接后，重启时 PID 1 的 `cat >` 会以 root 权限覆写任意目标文件。
- **优化建议**：
  1. `give_to_run_user` 一律使用 `chown -h`；对 `AUTH_FILE`、`SETTINGS_FILE`、`${download_dir}` 显式拒绝符号链接（`[ -L ... ] && die ...`）。
  2. 每次启动前先 `rm -rf` 重建 `/tmp/labwc`、`/tmp/chromium-config`、`/tmp/nginx`（对齐 `sockets_init`），并将 root 生成的配置文件放在 root 属主目录中，仅将 worker 可写子目录（如 `/tmp/nginx/{client_body,proxy,...}`）交给 `RUN_USER`。

### 2. GPU 透传时降权进程意外获得 `root` 附加组（GID `0`）
- **位置**：[privileges.sh](../entrypoint/lib/privileges.sh#L106-L114)
- **问题**：
  - `for dev in /dev/dri/* /dev/nvidiactl /dev/nvidia[0-9]*` 使用 `[ -e "${dev}" ]`（未限制字符设备 `[ -c ]`），且未排除 `dev_gid = 0`。
  - 启用 `compose.gpu.yaml` 时 `/dev/dri/by-path` 目录属主为 `root:root`（gid `0`）；启用 `compose.gpu-nvidia.yaml` 时 `/dev/nvidiactl`、`nvidia0` 通常为 `0666 root:root`（gid `0`）。导致包括无沙箱 Chromium 在内的全部降权服务都带有附加组 `0`（`root`），可访问任何 `0640 root:root` 文件。
- **优化建议**：改为 `[ -c "${dev}" ] || continue`，并跳过 `[ "${dev_gid}" = "0" ]`（以及已具备 world-rw `0666` 的设备节点）。

### 3. 公网 Web 端口无鉴权暴露 `auth-server` 内部接口（`/check/cdp` 等），且 `/check/cdp` 无限流无日志
- **位置**：[nginx.sh](../entrypoint/lib/nginx.sh#L468-L480)、[server.mjs](../auth-server/server.mjs#L304)、[store.mjs](../auth-server/src/store.mjs#L72-L79)、[nginx.sh](../entrypoint/lib/nginx.sh#L245-L248)
- **问题**：
  - `location ${AUTH_SUBPATH}/` 设为 `auth_request off` 并直接反代到 `AUTH_SOCKET:/`，仅屏蔽了 `= /api/watch`，使得 `<CONSOLE_SUBPATH>/__auth/check/cdp`、`/__auth/check/web`、`/__auth/page` 可在公网 HTTP/HTTPS 端口直接访问：
    - 未登录攻击者请求 `/__auth/check/cdp` 可探知是否配置了 CDP API Key（绕过 `/api/state` 的隐藏），且即使 `CDP_PORT` 已在防火墙内隔离，仍可在 80/443 端口上高速暴力枚举 API Key。
    - `/__auth/check/web` 允许客户端伪造 `X-Original-Method` / `X-Original-Upgrade` 探测内部逻辑。
  - 同时，`/check/cdp` 本身**既无限流也无失败日志**（与 `PUT /api/apikey` 10 次/15 分钟限流矛盾），且 nginx 过滤了 `/json*` 访问日志，API Key 最短允许 8 字符且为无盐 SHA-256，极易被静默高速爆破。
- **优化建议**：
  1. 在 `nginx.sh` 中对 `${AUTH_SUBPATH}/` 改为显式放行白名单（`= /`、`= /ui.js`、`= /client.js` 及 `/api/` 排除 `= /api/watch`），或至少显式 `return 404` 拦截 `/check/` 与 `= /page`。
  2. 为 `/check/cdp` 增加独立的 `Limiter` 实例与限流日志（注意 nginx `auth_request` 仅识别 `2xx/401/403`，限流时返回 `403` 并通过 `error_page 403 = @agentene_cdp_throttled` 输出 `429` JSON）。

### 4. `auth-server` 异步 `scrypt` 校验前的限流 check-then-act 竞态（绕过限流 + 线程池 DoS）
- **位置**：[server.mjs](../auth-server/server.mjs#L186-L196)、[server.mjs](../auth-server/server.mjs#L229-L237)、[limiter.mjs](../auth-server/src/limiter.mjs#L25-L39)
- **问题**：
  - `requireSecret()` 和 `POST /api/login` 先检查 `limiter.blockedFor(address)`，再 `await store.checkLogin(...)`（异步 `scrypt` N=16384，单次耗时 30–100 ms、占约 16 MiB），结束后才调 `limiter.fail(address)`。
  - 同一 IP 并发发起 200 个登录请求时，全部在首个 `scrypt` 返回前以 `count === 0` 通过检查，单轮即可绕过 `MAX_FAILURES = 10` 执行 200 次猜测，同时打满 libuv 线程池与内存。
- **优化建议**：在 `Limiter` 中增加按 IP 追踪在途次数（或 `await` 前悲观预扣、成功时清零），并加全局并发 `scrypt` 上限（如 8–16，超限时立即返回 `429`/`503`）。

### 5. `input-overlay` 默认 `text` 模式密码明文泄露（TOCTOU 竞态 + 闭源 Shadow DOM / XHTML 绕过）
- **位置**：[pipe.mjs](../cdp-gateway/src/pipe.mjs#L168-L182)、[input-overlay.mjs](../cdp-gateway/src/input-overlay.mjs#L73-L84)、[input-overlay.mjs](../cdp-gateway/src/input-overlay.mjs#L431-L478)、[input-overlay.mjs](../cdp-gateway/src/input-overlay.mjs#L556-L627)
- **问题**：
  - **TOCTOU 竞态**：`pipe.send()` 触发 `'input'` 后立即把 `Input.insertText` / `Input.dispatchKeyEvent` 写入 Chromium 管道，不等待 `input-overlay.mjs`。首次在登录页输入时 `askPage()` 需 4 次串行 CDP 往返（`attachToTarget` → `getFrameTree` → `createIsolatedWorld` → `evaluate`）；即便 `worldId` 已缓存，连续键入密码 + `Tab`/`click('#submit')` 时，Chromium 会先执行完输入并移走焦点，`askPage()` 后置查询时看到的是非敏感按钮，导致密码以明文广播给所有覆盖层观众。
  - **DOM 绕过**：`PAGE_FACTS`（第 75–81 行）仅遍历开放式 `e.shadowRoot`，遇到 `attachShadow({ mode: 'closed' })` 内的密码框会停在宿主自定义元素上误判 `sensitive: false`；且 `e.tagName` 未转大写，在 `application/xhtml+xml` 文档中 `'input'`/`'iframe'` 匹配失败。
- **优化建议**：
  1. `PAGE_FACTS` 中规范化 `const tag = (e?.tagName || '').toUpperCase()`，并将焦点落在非原生可编辑的自定义元素（如含 `-` 且非 `isContentEditable`）或未知容器时保守视为敏感（或通过 `DOM.describeNode({ pierce: true })` 探测闭源 Shadow DOM）。
  2. 当 `INPUT_OVERLAY === 'text'` 且存在覆盖层订阅者时，对 `Input.insertText` / 可打印键事件在写入 Chromium 管道前完成焦点探测（预热 `ownSession` + isolated world 保持单次快速往返，超时则 fail-closed 按 `sensitive: true` 脱敏）。

---

## P1 — 严重缺陷与可靠性风险（7 项）

### 6. `ci.yaml` `release-tag` 的 Chrome 变更检测存在误触发缺陷（当前 `dev` 分支已潜伏）
- **位置**：[ci.yaml](../.github/workflows/ci.yaml#L1002-L1003)
- **问题**：
  - 当前使用 `git diff "$BASE" HEAD -- Dockerfile | grep -Ec '^[-+]ARG CHROME_VERSION='` 判断是否变更了 Chrome 版本，这只检测了该行是否在 diff 中被移动/修改，**不比较版本值是否真的变化**。
  - 当前 `dev` 分支上的 `58e33e8` 调整了 `Dockerfile` 层顺序，将 `ARG CHROME_VERSION=158.0.8127.107` 移动了行号但未改版本值。若将 `dev` 合并到 `main` 而未改 `VERSION`，`grep -Ec` 会返回 `2` 并误判为 `kind=chrome`，触发 `publish` 覆写既有 `<VERSION>-<chrome>` 标签并移动 `latest`。
- **优化建议**：从 `git show "${BASE}:Dockerfile"` 提取旧的 `ARG CHROME_VERSION=` 值，仅当 `[ "${CHROME_BEFORE}" != "${CHROME}" ]` 时才判定 `kind=chrome`。

### 7. `chrome-update.yaml` 仍缺少 bump PR 失败告警，且 `ci.yaml` 头部注释与代码不符
- **位置**：[chrome-update.yaml](../.github/workflows/chrome-update.yaml#L209-L236)、[ci.yaml](../.github/workflows/ci.yaml#L38-L40)
- **问题**：
  - 11-26 审查 P1 #1 的追踪告警尚未合入：当每日 Chrome bump PR 的 CI 失败时，`chrome-update.yaml` 每天依然绿灯退出，无人收到告警。
  - [ci.yaml](../.github/workflows/ci.yaml#L38-L40) 已经写明 *"chrome-update.yaml also watches that PR's checks: a failing one opens one tracking issue and turns its own run red"*，与当前实际不符。
  - 另外第 225 行未检查 `steps.pr.outputs.pull-request-number != ''`，可能以空参数调用 `gh pr merge "" --auto --squash`。
- **优化建议**：在 `chrome-update.yaml` 补齐 PR check 状态巡检 + 单一去重 tracking issue + 失败标红，并保护 `pull-request-number` 非空；若暂不实现则先修正 `ci.yaml` 注释。

### 8. `publish` 依赖 GHA 缓存二次构建，存在“发布未经冒烟测试的新镜像”风险
- **位置**：[ci.yaml](../.github/workflows/ci.yaml#L166-L175)、[ci.yaml](../.github/workflows/ci.yaml#L1252-L1261)
- **问题**：
  - `1a8618a` 取消了 `verify` 推临时 tag 后，改为 `publish` 重新执行 `docker/build-push-action` 依赖 `cache-from: type=gha`；同时移除了 pip hash 锁与源码包 sha256，且 `apt-get` 本身不钉小版本。
  - 所有 PR 和 `dev` 推送都写入默认缓存 scope（受 10 GB LRU 淘汰约束）；一旦在 `verify` 与 `publish` 之间（或重跑失败的 `publish` 时）缓存失效，`publish` 会从上游实时拉新包构建并直接推送未经测试的镜像。此外第 1261 行 `publish` 还冗余地再次 `cache-to: type=gha,mode=max`。
- **优化建议**：在 `verify`（保持 `contents: read`）通过后将已测试镜像以 OCI tarball（`zstd` 压缩、`retention-days: 1`）上传为 workflow artifact，`publish` 直接加载/按原样推送（`crane`/`skopeo` 或 `docker load`），保证字节级“所测即所发”；至少应删去 `publish` 的 `cache-to` 并隔离 `scope=pr` 与 `scope=main`。

### 9. `supervisor_wait` 使用无效的 `wait -n -t 0.2`，且 `supervisor_cleanup` 未跳过僵尸进程导致每次关停强制卡满 2 秒
- **位置**：[supervisor.sh](../entrypoint/lib/supervisor.sh#L22-L37)、[supervisor.sh](../entrypoint/lib/supervisor.sh#L90-L109)
- **问题**：
  - 第 103 行 `wait -n -t 0.2 2>/dev/null || true`：GNU bash 的 `wait` 没有 `-t` 参数（直接报错退出码 2），仅靠第 107 行无条件 `sleep 0.2` 才没打满 CPU（而 `TICK_HOOKS` 为空时该 `sleep 0.2` 又成了多余延迟）。
  - `supervisor_cleanup` 在 trap 内执行，bash 在调用 `wait` 前不会回收已退出的子进程，所有优雅退出后的服务均呈僵尸态（`Z`），`kill -0` 对僵尸进程仍返回 0，导致 `for _ in $(seq 1 20)` 永远无法提前 `break`——每次 `docker stop` 或控制台重启都硬等满 2.0 秒并向僵尸发送 `SIGKILL`。
- **优化建议**：`TICK_HOOKS` 非空时直接用 `sleep 0.2`（或内置 `read -t 0.2`），为空时 `wait -n` 并去掉尾部无条件 `sleep 0.2`；`supervisor_cleanup` 通过读取 `/proc/${pid}/stat` 跳过状态为 `Z` 的进程，待所有活进程退出即立刻 `break` 并 `wait`。

### 10. `CdpPipe.connect()` 返回已关闭或早拆离的 `PipeConnection`，永久锁死休眠槽位并挂死 `Mux`/`relay`
- **位置**：[pipe.mjs](../cdp-gateway/src/pipe.mjs#L120-L129)、[pipe.mjs](../cdp-gateway/src/pipe.mjs#L318-L324)、[upgrade.mjs](../cdp-gateway/src/upgrade.mjs#L60-L66)、[upgrade.mjs](../cdp-gateway/src/upgrade.mjs#L110-L126)、[mux.mjs](../cdp-gateway/src/mux.mjs#L198)、[relay.mjs](../cdp-gateway/src/relay.mjs#L28-L58)
- **问题**：
  - 若 `Target.attachTo*` 返回后到 `connect()` 恢复微任务之间管道关闭，第 126 行会同步执行 `conn.gone()` 并返回已处于 `CLOSED` 态（且 `'close'` 已派发完毕）的 `conn`。
  - 若 Chromium 在同一读块内连续返回 attach 应答和 `Target.detachedFromTarget`，`#rootEvent` 先于 `this.#sessions.set` 运行，返回一个永远不会 `'close'` 的死 `PipeConnection`。
  - 下游连锁后果：`upgrade.mjs:64` 的 `upstream.once('close', () => context.relays--)` 永不触发，导致 `context.relays` 永久 `>= 1`、该隔离上下文永久无法休眠；`Mux.adoptMain` 与 `relay()` 挂在已死连接上，客户端请求被静默丢弃并永久挂起。
- **优化建议**：`pipe.mjs:connect()` 在 `this.closed` 或 attach 期间收到该 `sessionId` 的 `detached` 时直接 `throw`；同时在 `upgrade.mjs`、`Mux.adoptMain`、`relay()` 中对 `readyState !== OPEN` 做纵深防御。

### 11. 隔离上下文休眠/唤醒状态机 4 处高危缺陷
- **位置**：[contexts.mjs](../cdp-gateway/src/contexts.mjs#L267-L278)、[contexts.mjs](../cdp-gateway/src/contexts.mjs#L344-L356)、[contexts.mjs](../cdp-gateway/src/contexts.mjs#L443-L465)、[context-session.mjs](../cdp-gateway/src/context-session.mjs#L63-L69)、[context-session.mjs](../cdp-gateway/src/context-session.mjs#L206-L220)、[context-session.mjs](../cdp-gateway/src/context-session.mjs#L236-L239)、[context-restore.mjs](../cdp-gateway/src/context-restore.mjs#L14-L39)
- **问题**：
  1. **`s.frameId` 空指针可致整容器重启**（[context-session.mjs:239](../cdp-gateway/src/context-session.mjs#L239)）：前后行均用了 `s?.`，唯独第 239 行在 `Page.getFrameTree` 回包时直接写 `s.frameId = ...`。若请求在途时会话已移除，事件回调中的未捕获 `TypeError` 会触发 `uncaughtException` 并令 PID 1 重启整个容器。
  2. **`hibernateNow()` 期间崩溃留下永久僵尸槽位**（[contexts.mjs:272-278](../cdp-gateway/src/contexts.mjs#L272-L278)）：`captureTabs` 期间 Chromium 退出时，`proc.once('exit')` 与 `adopt()` 因处于 `hibernating`/`quiescing` 跳过清理；`catch` 分支缺少 `if (!this.pipe || this.pipe.closed) this.destroy(...)` 检查，直接把已死上下文复位成 `state='running'`、`slot=true`、`pipe=null`，永久泄漏一个 `MAX_CONTEXTS` 槽位。
  3. **单个卡死实例拖死 `makeRoom()` 整个 15 秒预算**（[contexts.mjs:450, 463](../cdp-gateway/src/contexts.mjs#L450)）：`Promise.allSettled` 对所有候选调用 `Target.getTargets` 时共用剩余 `deadline`（15 秒），只要有一个实例卡死就会耗尽全部 15 秒；之后选中健康 victim 调 `hibernateNow(..., deadline)` 时 `Date.now() > deadline` 已立即超时，且未捕获单 victim 失败以尝试下一候选；`captureTabs` 内多处 `pipe.call` 亦未传递 `deadline`。
  4. **`restore()` 崩溃持锁挂满 15 秒 & `wake()` 回滚漏释放槽位**：`restoring` 期间 Chromium 退出不会立即 reject `this.pending` 中的 `rpc()`，导致持有全局 `ContextRegistry.serialize()` 锁挂满 15 秒；`wake()` 的 `catch` 中若 `finishSessionFiles(this, false)` 抛错，会跳过后续 `this.slot = false`、`state` 复位与 `session.flush(err)`。
- **优化建议**：第 239 行加 `s &&` 守卫；`hibernateNow()` `catch` 中检查 `!this.pipe || this.pipe.closed` 并销毁；`makeRoom()` 的 `Target.getTargets` 探测设独立短超时（如 `Math.min(1000, remaining)`）并循环重试下一健康候选，同时将 `deadline` 透传进 `captureTabs()`；`restoring` 期 `upstream` 关闭时立即 reject 全部 `this.pending`；`wake()` `catch` 保护 `finishSessionFiles(this, false)` 使其不阻断槽位释放。

### 12. `console-live.mjs` `syncCast()` 未捕获 `physicalTarget()` 异常致订阅永久失步，且换管后 `Screencast` 卡死
- **位置**：[console-live.mjs](../cdp-gateway/src/console-live.mjs#L178)、[console-live.mjs](../cdp-gateway/src/console-live.mjs#L199-L218)、[screencast.mjs](../cdp-gateway/src/screencast.mjs#L67-L81)
- **问题**：
  - `console-live.mjs:204` 调用 `contexts.get(name)?.physicalTarget(want)` 未加 `try/catch`。当休眠上下文刚唤醒、本轮 `listing` 为空而 `view.current` 仍留有旧逻辑 ID 且尚未重映射时，`physicalTarget()` 抛错直接中止 `tick()`，跳过第 181 行 `broadcast(ops)`——而 `settingsSent`、`aiSent` 和 `views` 此时已被更新，该轮所有增量永久丢失，已连控制台状态与服务端永久失步。
  - `syncCast()` 仅比对 `logicalId === want`，未检查 `pipe` 是否已更换；若 `Screencast` 正处于重试退避中（`onEnd` 尚未绑定），快速休眠/唤醒后 `view.cast` 会一直对已关闭的旧 `pipe` 重试。
- **优化建议**：在 `syncCast()` 中 `try/catch` 包裹 `physicalTarget(want)`（并隔离单个浏览器的缩略图错误，保证 `broadcast(ops)` 必执行），同时在 `syncCast()` 中比对 `view.cast?.pipe === pipe && view.cast?.id === physicalId`（在 `Screencast.start()` 捕获 `pipe.closed` 时直接触发 `onEnd()`）。

---

## P2 — 中危安全加固、边界缺陷与稳定性优化（22 项）

### 安全与认证（4 项）
13. **`CDP_FILE_DIRS` 悬空符号链接绕过** — [file-access.mjs:71-79](../cdp-gateway/src/file-access.mjs#L71-L79)：当允许目录下存在指向外部不存在目标（如首次初始化前的 `/browser/settings/auth.json`）的悬空软链时，`fs.realpathSync` 抛 `ENOENT`，被当成合法新路径放行。建议在 `ENOENT` 分支执行 `fs.lstatSync`，若 `isSymbolicLink()` 为真则拒绝（或迭代 `readlinkSync` 解析）。
14. **登出吊销在容器重启后失效 + 登出与改密/改 Key TOCTOU** — [revocations.mjs:11-15](../auth-server/src/revocations.mjs#L11-L15)、[server.mjs:241-284](../auth-server/server.mjs#L241-L284)：会话签名密钥持久化在 `auth.json`，而吊销列表仅在内存中，导致用户在控制台点击“重启”后 7 天内已登出的 cookie 复活；另 `PUT /api/credentials` 与 `PUT /api/apikey` 在异步 `requirePassword` 之后未复查 `sessionOf(req)`，在途请求可在 `logout` 后仍修改 Key 或签发已吊销 `sid` 的新 cookie。建议持久化未过期的吊销摘要（随 session 密钥轮换清空），并在 `requirePassword` 后复查会话未吊销。
15. **`sameOrigin()` / `consoleOriginDenied()` 跨协议与默认端口/大小写缺陷** — [server.mjs:105-113](../auth-server/server.mjs#L105-L113)、[console-auth.mjs:18-25](../cdp-gateway/src/console-auth.mjs#L18-L25)：仅比对 `new URL(origin).host === req.headers.host`，既放行 HTTP→HTTPS 跨协议请求，又因 `URL.host` 自动小写并去除 `:80`/`:443` 导致合法客户端（如 `Host: example.com:443` 或大写 Host）被误拒 403；`console-auth.mjs` 还把空串 `Origin: ""` 放行。建议结合 `X-Forwarded-Proto` 比对规范化后的完整 `origin`。
16. **默认非 root 模式下内部 Unix Socket 权限过宽** — [common.sh:98-102](../entrypoint/lib/common.sh#L98-L102)、[listeners.mjs:26](../cdp-gateway/src/listeners.mjs#L26)、[server.mjs:338](../auth-server/server.mjs#L338)：`/tmp/agentene` 为 `0755`、全部 socket 为 `0666`，非 root 模式下容器内其他用户可直接绕过 nginx 访问全部内部 socket。建议非 root 模式将 `SOCKET_DIR` 设为 `0700`（`RUN_UID:RUN_GID`），`RUN_USER=0` 模式设为 `0750`（`root:nogroup`）。

### Entrypoint、Nginx 与构建（6 项）
17. **`ALLOWED_HOSTS` / `PORT_FORWARDS` 校验缺口** — [nginx.sh:132-147](../entrypoint/lib/nginx.sh#L132-L147)、[nginx.sh:168-194](../entrypoint/lib/nginx.sh#L168-L194)、[nginx.sh:522](../entrypoint/lib/nginx.sh#L522)：`ALLOWED_HOSTS` 含 `localhost`、重复项、`example.com,.example.com`、`default` 或中间 `*` 会让 `nginx -t` 在所有服务启动后失败；`nginx_forward_target_ok` 未先断言含冒号，放行 `3080=80`；`PORT_FORWARDS` 的 `resolver ... ipv6=off` 阻断纯 AAAA peer。建议在 `nginx_prepare()` 统一前置校验与规范化 `ALLOWED_HOSTS`，为 `PORT_FORWARDS` 补冒号检查并移除 `ipv6=off`。
18. **`RUN_USER=0` 残留清理缺失与 >16 KB 请求体 500 + `/tmp/.X*-lock` 永不清理** — [privileges.sh:23-27](../entrypoint/lib/privileges.sh#L23-L27)、[nginx.sh:207-214](../entrypoint/lib/nginx.sh#L207-L214)：`RUN_USER=0` 跳过残留 socket 清理，且 `/tmp/nginx/*` 仍属 `root` 导致 `nobody` worker 缓冲 >16 KB 请求体报 500；所有模式重启前均未清理 `/tmp/.X*-lock`（OOM/SIGKILL 重启后易因 PID 复用导致 Xvfb 启动失败）。
19. **`desktop-raise-new-windows.sh` 依赖未声明的 `pkill` 且静默吞错** — [desktop-raise-new-windows.sh:28-33](../entrypoint/helpers/desktop-raise-new-windows.sh#L28-L33)：`Dockerfile` 未显式安装 `procps`，且 `pkill -HUP -x labwc || true` 会隐藏命令缺失或发信号失败；写入 `/tmp/desktop-raise-new-windows` 非原子。建议在 `display-wayland.sh` 写入 `/tmp/labwc/pid` 并改用 bash 内置 `kill -HUP`，配合临时文件 + `mv -f` 原子更新状态文件。
20. **`healthcheck.sh` 在默认开启登录时无法检测 Selkies / `cdp-gateway` 挂死** — [healthcheck.sh:20-36](../entrypoint/helpers/healthcheck.sh#L20-L36)：`ENABLE_AUTH=true` 下未认证探针在 nginx `auth_request` 阶段即返回 `401` 并被视为健康，完全未触达后端。建议补充对已启用内部 Unix socket（`CONSOLE_SOCKET`、`SELKIES_SOCKET`、`CDP_GATEWAY_SOCKET`）的 `curl --unix-socket` 探测。
21. **启动期就绪探针不检测目标进程早退** — [selkies.sh:40-46](../entrypoint/lib/selkies.sh#L40-L46)、[cdp-gateway.sh:78-83](../entrypoint/lib/cdp-gateway.sh#L78-L83)、[auth.sh:44-45](../entrypoint/lib/auth.sh#L44-L45)、[display-wayland.sh:120-121](../entrypoint/lib/display-wayland.sh#L120-L121)：仅 `audio.sh` 检查了 PID 存活，其余服务启动崩溃后需白等 5–30 秒超时（Selkies 还会打印误导性告警并先起 nginx）。建议探针函数统一检测 `kill -0 "${pid}"`，早退即立刻 `die`。
22. **`Dockerfile` 回归：Selkies wheel 下载重试退化** — [Dockerfile:197-215](../Dockerfile#L197-L215)：注释仍写着针对 GitHub CDN 30s+ 504 突发做了约 100s 重试，但 `58e33e8` 将 `--retry 10 --retry-delay 10` 改回了 `--retry 3`（仅 7s）。建议恢复 `--retry 10 --retry-delay 10`。

### CDP 网关核心、上下文与生命周期（6 项）
23. **`Mux` ID 泄漏/冲突与会话路由竞态** — [mux.mjs:161, 405-521, 837-858](../cdp-gateway/src/mux.mjs#L405-L521)：
    - 非整数 JSON-RPC ID 逃过 `REPLY_HEAD` 正则，导致 `mainInFlight` 永久泄漏并在 `mainGone()` 时错发错误回包；
    - `main` 与 `context` 共用单一 `this.pending` Map，重复/同 ID 并发时可覆盖记录，造成 `Browser.getWindowForTarget` 漏改写窗口 ID，后续 `setWindowBounds` 错发到主浏览器；
    - `fromClientSession()` 漏处理 `Target.disposeBrowserContext`（既无法销毁 `this.alias` 也未清理 `this.innerContexts`）；
    - `viaContextBrowserSession()` 失败时 `contextGone` 已清空 `this.context`，导致 `routesContext()` 为 `false`，排队指令错发给 `main`；`mergedTargets()` 未校验 `this.context === context` 竞态。
24. **异步升级未处理半关闭 socket & `refuseUpgrade` 泄漏 FD/`auth.sock` watch** — [upgrade.mjs:91-127](../cdp-gateway/src/upgrade.mjs#L91-L127)、[respond.mjs:7-10](../cdp-gateway/src/respond.mjs#L7-L10)、[desktop-stream.mjs:90](../cdp-gateway/src/desktop-stream.mjs#L90)：`http.Server` 默认 `allowHalfOpen: true`，异步等待期间客户端断开只触发 `end` 而 `socket.destroyed` 仍为 `false`；`refuseUpgrade()` 仅调 `socket.end()` 未在 `finish` 时 `socket.destroy()`，在 `selkies.sock` 502 等场景下会令已开的 `/api/watch` 滞留。
25. **`SIGTERM` 关停被 `closeSettings()` 卡在 15 秒上下文锁之后 + server 缺运行时 `'error'` 监听** — [server.mjs:55-86](../cdp-gateway/src/server.mjs#L55-L86)、[listeners.mjs:18-22](../cdp-gateway/src/listeners.mjs#L18-L22)：关停应先调 `contexts.close()` 并给 `closeSettings()` 设短超时（如 1s），确保在 supervisor 2s 宽限期内完成浏览器有序清理；`crash()` 也应调 `closeSettings()`；每个监听 server 应保留运行时 `error` 监听防止 `EMFILE` 触发 `uncaughtException`。
26. **`ContextSession` / `ContextJournal` / `ProtocolIds` 多处协议与内存缺陷** — [context-session.mjs](../cdp-gateway/src/context-session.mjs#L283-L469)、[context-journal.mjs:112-159](../cdp-gateway/src/context-journal.mjs#L112-L159)、[context-protocol.mjs:47-116](../cdp-gateway/src/context-protocol.mjs#L47-L116)：
    - 客户端未调用 `Page.getFrameTree` 时 `s.frameId` 为 `undefined`，休眠会清空全部主帧 world 与 isolated world（应在 `entry()` 初始化为 `targetId` 并在顶层 `Page.frameNavigated` 更新）；
    - `restore()` 重复回放 `Page.createIsolatedWorld` 两次，且无条件遗留 `Runtime.enable`；导航后未清理旧文档的 `world:*` journal；空 URL（`""`）标签页恢复就绪等待必满 15 秒超时；`restoring` 期弹窗页/detach 事件处理失步；`quiescing`/`restoring` 期 `localResult()` 本地处理 `Target.detachFromTarget` 会造成逻辑/物理会话失步；
    - `ContextJournal` 将 `Browser.grantPermissions` 误写为 `p.permission`（实为 `p.permissions` 数组）导致同源多次授权互相覆盖；`Runtime.addBinding(executionContextId)` 跨导航未清理；`size`/`helper` blocker 永不解除；
    - `ProtocolIds` 存在从未被读取的 `used` Set 且 `restart()` 未清空，跨休眠/唤醒周期持续泄漏内存。
27. **`cloneProfile()` / `destroy()` / `storage-sync` / `main-browser` 并发与清理边界** — [profile.mjs:29-62](../cdp-gateway/src/profile.mjs#L29-L62)、[contexts.mjs:86, 315-343, 398-401](../cdp-gateway/src/contexts.mjs#L398-L401)、[storage-sync.mjs:90-161](../cdp-gateway/src/storage-sync.mjs#L90-L161)、[main-browser.mjs:68-92](../cdp-gateway/src/main-browser.mjs#L68-L92)：
    - `cloneProfile()` 无并发上限易触 `EMFILE`、拷贝活体 SQLite `*-shm` 有损坏风险、失败时与 `destroy()` 的 `fs.rm` 竞争，且 `destroy()` 若 `fs.rm` 抛错会跳过 `registry.forget(this)`；
    - `Context.start()` 中 `snapshotLocalStorage()` 未加 `try/catch`（主浏览器异常退出会带崩隔离上下文创建），`restoreLocalStorage()` 超时后仍向未就绪页面执行 `DOMStorage.clear`；
    - `wake()` 在 `restoreTabs()` 循环中不检查 `this.destroyed`，末尾还可能在 `destroy()` 之后覆盖 `this.state = 'running'`；
    - `mainBrowser.stop()` 无法取消处于 `prepareBrowserLaunch()`/`restoreScreen()` 阶段的启动，且 spawn 失败时漏调 `pipe.close()`。

### 前端、认证客户端与输入覆盖层（4 项）
28. **账户页（`/__auth/`）中文加载后被静默重置为英文** — [page.html:182, 234](../auth-server/page.html#L234)、[client.js:40-43](../auth-server/client.js#L40-L43)、[ui.js:368](../auth-server/ui.js#L368)：`page.html` 传 `'zh'`，而 `ui.js` 严格判断 `=== 'zh-CN'`，导致异步 `mount()` 完成后 Access 行与对话框全部变回英文。建议在 `ui.js` 兼容 `/^zh\b/i` 并统一 `page.html` 传参。
29. **`auth-server/client.js` 断连 0 ms 无限循环与 `recheck()` 丢弃** — [client.js:64-76, 93-101](../auth-server/client.js#L64-L76)：`ws/session` 握手成功即刻断开时，`opened === true` 会无延迟调用 `recheck()` 并在 200 OK 后立即重连，形成 0 ms 死循环狂打 `/api/renew` 和 WS 升级；且 `busy === true` 时触发的 `recheck()`（如 `online`/`onclose`）会被静默丢弃。建议仅在连接稳定维持数秒后才重置退避，并增加 `pendingRecheck` 标记。
30. **`input-overlay` 内存泄漏、坐标偏移与队列无界** — [input-overlay.mjs:397-423, 431-440, 556-568, 663-676, 766-778](../cdp-gateway/src/input-overlay.mjs#L556-L568)、[overlay.js:557-564](../cdp-gateway/overlay.js#L557-L564)、[screen.mjs:13-19](../cdp-gateway/src/screen.mjs#L13-L19)：
    - 仅开控制台（无 overlay）或模拟视口时 `targetOf()` 创建的 `Target` 因无 `t.session` 永不被 `forgetSession` 回收；
    - `factsOf(t, true)` 刷新 `t.facts.at` 却未刷新几何，持续输入会饿死 `ask(t)`；
    - HiDPI 下切换 `overlay.mode` off→on 会丢失 `screen` 尺寸，非最大化 Wayland 窗口 `readScreen()` 未除 `Scale:`，导致指针坐标偏移 `1/DPR`；
    - `t.queue` 在页面卡死/弹窗时无上限增长；`askPage()` 在 `Runtime.evaluate` 返回 `exceptionDetails` 时未清空坏 `worldId`。
31. **控制台 UI 交互状态缺陷** — [console-ui.js:548-563](../cdp-gateway/console-ui.js#L548-L563)、[settings-ui.js:89-96, 145-147](../cdp-gateway/settings-ui.js#L89-L96)：`Start browser` 请求失败后按钮永久禁用为 `"Starting…"`；`settings-ui.js` 修改非 `overflow` 字段时不触发渲染导致 `"Currently saved"` 提示缺失，且服务端收敛到草稿值时 `dirty` 不会自动清除。

### CI、测试、脚本与文档（4 项）
32. **CI 探针与内联脚本缺少超时，异常时可挂满 60 分钟** — [smoke-lib.sh:78](../.github/tests/lib/smoke-lib.sh#L78)、[ci.yaml:393-411, 775-780, 826-831](../.github/workflows/ci.yaml#L775-L780)、[input-overlay.mjs:36-49](../.github/tests/input-overlay.mjs#L36-L49)、[context-native-restore.mjs:31, 276](../.github/tests/context-native-restore.mjs#L31)：`http_code()` 及约 20 处 `wait_until ... curl` 均缺 `--max-time`；`Browser.close` 冒烟不关 WS 且无超时，回归时 Node 事件循环永不退出。另缺 `Host: cafe.de`、`ALLOWED_HOSTS=*`、`PORT_FORWARDS` 测试；`input-overlay.mjs` 与 `util.test.mjs:42-50` 依赖固定 `sleep`/300ms 子进程冷启动易抖动。
33. **两处测试断言本身失效** — [restart.test.mjs:131](../cdp-gateway/test/restart.test.mjs#L131) 含有 `|| true` 掩盖了顺序断言；[console-restart.py:49-56](../.github/tests/console-restart.py#L49-L56) 的 `COOKIE_PROBE` 用 `ws.once('message')` 未过滤 `message.id`，收到任意事件帧即误消费。
34. **`update-chrome-node.mjs` 容错过宽** — [update-chrome-node.mjs:155, 172, 195-200](../update-chrome-node.mjs#L155-L200)：4 个目标文件缺失/不可读时仅打印 `SKIP` 并退出 `0`（即使 `--check`）；`r.lts !== false` 会把 `undefined`/`null` 误判为 LTS；未校验 feed 返回的 `chromeVersion` 格式；`fetchJson` 无瞬时重试。
35. **文档与示例命令失配** — [CONTRIBUTING.md:48-52](../CONTRIBUTING.md#L48-L52) 与 [AGENTS.md:83-87](../AGENTS.md#L83-L87) 中的 `web-smoke` 命令因默认 `ENABLE_AUTH=true` 返回 401 而必败；[README.md](../README.md) 与 [README.zh-CN.md](../README.zh-CN.md) 有 5 处过时矛盾（第 536/534 行引用已移除的缩放开关、第 215/221 行称语言按浏览器本地保存、第 171 行称 `Browser.close` 会停容器、第 29/471 行称默认语言 `en-US` 而非 `Auto`、英文版第 225–226 行残留旧文案 *AI input detail*）。

---

## P3 — 性能优化与工程卫生（按收益排序）

| 优先级 | 位置 | 现状 | 优化建议 | 预期收益 |
| --- | --- | --- | --- | --- |
| **高** | [ci.yaml:149-924](../.github/workflows/ci.yaml#L149-L924) | 18 个冒烟步骤串行约 16 分钟，`smoke_hibernation` 占 51%，前置失败隐藏后续全部结果 | 拆 `build`（导出 OCI artifact）+ 4–5 路并行 `verify` matrix | CI 墙钟 ~16 min → ~5–7 min，故障隔离清晰 |
| **高** | [console-ui.js:814](../cdp-gateway/console-ui.js#L814)、[console-live.mjs:105-114](../cdp-gateway/src/console-live.mjs#L105-L114) | 客户端每收到任意 WS 帧（含每 2s 缩略图）都整表重渲染 `settingsEditor`；服务端每 1s tick 重建并双序列化 `settingsView()`/`ai` | 删 `console-ui.js:814` 冗余调用；`settings.mjs` 暴露版本号/缓存视图，单次序列化 | 消除持续 DOM 抖动与服务端无谓 GC |
| **高** | [desktop.mjs:28-38](../cdp-gateway/src/desktop.mjs#L28-L38) | Wayland 下无运行浏览器时仍每秒 spawn `wlrctl`，且 `console-live` 与 `input-overlay` 各自重复调用无合并 | 用 `pipeOf(name)` 过滤运行中浏览器；在 `desktop.mjs` 内做短 TTL 缓存 + in-flight 合并 | 空闲/高活跃控制台显著减少子进程开销 |
| **中** | [routes-console.mjs:63-71](../cdp-gateway/src/routes-console.mjs#L63-L71)、[routes-json.mjs:77-86](../cdp-gateway/src/routes-json.mjs#L77-L86)、[server.mjs:316-318](../auth-server/server.mjs#L316-L318) | 网关静态脚本与 1.1 MB `devtools-protocol.json` 每次请求读盘并重算 SHA-256；`auth-server` 的 `ui.js`/`client.js` 缺 ETag | 懒加载内存缓存 + 预计算 ETag（对齐 `auth-server` 读内存、对齐网关 ETag/304） | 消除重复磁盘 I/O 与哈希计算 |
| **中** | [upgrade.mjs:29, 119-126](../cdp-gateway/src/upgrade.mjs#L119-L126) | 仅服务端推送的控制台 WS（`/console/ws` 等）共用 CDP 的 256 MiB `maxPayload` | 为控制台 WS 使用独立 `consoleWss`（如 `maxPayload: 4096`） | 防止单个控制台连接耗尽 256 MiB 内存 |
| **中** | [browsers.mjs:24-48](../cdp-gateway/src/browsers.mjs#L24-L48) | `targetAddress()` 顺序 `await` 探测各 context，单个卡死拖慢其他浏览器 15s | 改为并行探测运行中浏览器 | 避免慢上下文阻塞 `/devtools/page/*` |
| **中** | [overlay.js:320-336, 444, 585-597](../cdp-gateway/overlay.js#L320-L336) | `serverMode === 'off'` 时仍每秒强制同步布局；滚轮高频新建带 `backdrop-filter` 的 DOM 节点；`clearDrawing` 清理不全；UTF-16 截断可劈裂 emoji | 关掉空闲轮询、按客户端复用滚轮节点、补全清理、按码点截断 | 降低浏览器合成层开销与内存碎片 |
| **中** | [desktop-background.sh:34](../entrypoint/lib/desktop-background.sh#L34)、[x11-desktop-background.c:117-131](../entrypoint/helpers/x11-desktop-background.c#L117-L131) | `ENABLE_SELKIES=false` 时仍启动壁纸进程并 `sleep 0.5`；X11 壁纸对自身 `ConfigureNotify` 回声做 3 次同步 X11 往返 | 无 Selkies 时跳过壁纸；忽略自身窗口事件 | 加速纯 CDP 启动并减少 X11 噪声 |
| **低** | [mux.mjs](../cdp-gateway/src/mux.mjs#L146-L940) | 940 行单类耦合 6 类职责（主浏览器容灾、上下文生命周期、替身会话、合并列表、热路径帧检、窗口映射） | 拆分主浏览器容灾与替身会话路由模块 | 降低状态机耦合，减少回归 |
| **低** | 杂项健壮性与可维护性 | [util.mjs:44](../cdp-gateway/src/util.mjs#L44) `Buffer` 拼接多字节 UTF-8 乱码；[routes-json.mjs:46-50](../cdp-gateway/src/routes-json.mjs#L46-L50) 跨 await 多次解引用 `mainBrowser.pipe`；[routes-console.mjs:158, 173](../cdp-gateway/src/routes-console.mjs#L158) 409/404 分类不一；[settings-schema.mjs:36](../cdp-gateway/src/settings-schema.mjs#L36) 未规范化 locale 大小写；[ui.js:329](../auth-server/ui.js#L329) `window.confirm()` 冻结 Selkies 视频流；[session-watches.mjs:29](../auth-server/src/session-watches.mjs#L29) 已销毁 `res` 泄漏 7 天定时器；[tls.sh:108](../entrypoint/lib/tls.sh#L108) 未显式 `chmod 600` 私钥且缺 `IP:::1`；[webgl-renderer-probe.mjs:30](../examples/webgl-renderer-probe.mjs#L30) `includes("101")` 握手检查与失败漏关标签；[hibernation-smoke.sh:18](../.github/tests/lib/hibernation-smoke.sh#L18) & [store.test.mjs:13](../auth-server/test/store.test.mjs#L13) 临时目录清理；[console-ui.js:601](../cdp-gateway/console-ui.js#L601) `.shot` 键盘不可达及少量死 CSS/注释 | 逐项收口（改动均在 1–15 行内） | 消除边角 bug 与技术债 |

---

## 建议推进批次

| 批次 | 范围 | 优先级理由 |
| --- | --- | --- |
| **第一批（安全急修）** | #1（`chown -h` + `/tmp` 隔离）、#2（GPU 排除 GID `0`）、#3（封堵 `/__auth/check/*` + `/check/cdp` 限流）、#4（`scrypt` 并发限流）、#13（悬空软链）、#15（`sameOrigin`）、#16（socket 目录权限） | 直接收口提权与认证绕过风险，改动小且边界清晰 |
| **第二批（网关与监督可靠性）** | #5（输入覆盖层防密码泄露）、#9（`supervisor.sh`）、#10（`CdpPipe.connect` 早关）、#11（休眠/唤醒 4 处高危缺陷）、#12（`console-live` `syncCast`）、#17–#22（entrypoint/Dockerfile 回归） | 消除可致容器崩溃、槽位永久泄漏、关停卡顿及构建 504 回归的生产问题 |
| **第三批（发布链路与网关深水区）** | #6（`release-tag` 值比对）、#7（`chrome-update` 告警）、#8（OCI artifact 所测即所发）、#23–#27（`Mux`/会话/Profile 边界）、#14（吊销持久化）、#28–#31（前端状态与中文修复） | 确保 `dev → main` 合并安全、发布链路可信、长运行无泄漏 |
| **第四批（提速与收尾）** | P3 性能优化（CI 并行化、控制台渲染、`wlrctl` 缓存、静态资源缓存）+ #32–#35（测试加固、脚本、文档同步） | 显著缩短 CI 时间并降低常驻开销 |
