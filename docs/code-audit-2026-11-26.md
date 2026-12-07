# 代码审查清单 — 2026-11-26

> **性质**：时间点快照。行号对应 `dev` 分支 `f1dd53b`（`VERSION` 0.1.10），后续提交后可能漂移。
>
> **范围**：约 1.66 万行源码 — entrypoint shell、CDP 网关、认证服务、CI 工作流与测试脚本、Dockerfile / compose / 构建脚本、文档。不含 `patches/*.patch`。
>
> **方法**：主审查 + 6 个专项子审查（shell、网关核心、上下文/休眠、控制台/UI、CI、基础设施/文档）。**所有 P1 与 P2 结论均经主审查回到源码逐条核实或本地复现**，没有一条仅凭子审查的一面之词。全程只读，审查期间仓库未改动。
>
> **基线**：`auth-server` 单测 22/22、`cdp-gateway` 单测 186/186 通过（本机 Node 24.16.0；镜像钉 Node 26）。hadolint / shellcheck / `docker build --check` 需要 docker，未运行。
>
> **规模**：P0 **0** 条 · P1 **5** 条 · P2 **33** 条 · P3 约 **45** 条 · 另列 10 项性能优化（非缺陷）。

## 严重度定义

| 级别 | 含义 |
| --- | --- |
| **P0** | 默认配置下可直接利用的漏洞，或数据丢失。**本次未发现。** |
| **P1** | 默认配置下就会命中、正在发生的生产问题，或直接违背文档承诺的隐私 / 功能缺陷。 |
| **P2** | 特定配置或前置条件下才触发的真实缺陷、安全加固缺口、健壮性问题、CI 发布流程的边界场景。 |
| **P3** | 边角 case、诊断信息、死代码、陈旧注释与文档。 |

---

## 修复状态（同日晚，`dev` 工作区，未提交）

除 **P1 #1** 外的修复都已提交到 `dev`。**P1 #1 的修复（#1 根因一节的网关改动、CI 的冒烟汇总门禁与重试、每日更新的跟踪 issue）已完成并验证，但按要求暂不提交**，留在工作区里待决定；下文关于它的描述对应那份未提交的改动。验证方式：网关单测 186 → **236**、认证服务单测 22 → **36**、`update-chrome-node` 新增 4 个单测；shellcheck / hadolint / `docker build --check` / actionlint 全部干净；用最终代码构建镜像后把 `ci.yaml` `verify` 的 19 个冒烟步骤在本机跑了一遍（除固定占用 9222 端口的那一步改端口外全部通过）；#1 的根因用 Chrome 158 镜像复现并量化。

| 范围 | 状态 | 说明 |
| --- | --- | --- |
| P1 #1 | 已修复并验证，**暂未提交**（待决定） | 见下文「#1 根因」；不带它时 Chrome 158 的 bump PR 仍会在休眠冒烟上失败，157 不受影响 |
| P1 #2–#5 | 已修复 | `! cmd` 断言 9 处（比清单多 6 处）；overlay 文本每次都重新问页面、在隔离世界里问；模拟视口按窗口差值判断；`update-chrome-node.mjs` 位置参数、`--node` 校验、两阶段写入 |
| P2 #6–#17、#19、#20 | 已修复 | #18 为有意保留一部分：唤醒后的 request id 保留到会话结束（`Network.getResponseBody` 等仍会用到） |
| P2 #21–#28、#30、#34、#35 | 已修复 | 发布改为按 digest 转标签（被测镜像即发布镜像）；每日更新失败会开唯一的跟踪 issue 并把定时任务标红；`context-hibernation.mjs` / `context-window-close.mjs` 仍保留各自的 `listing()` |
| P2 #29 | 部分有意为之 | Selkies 源码包与 3 个 wheel 钉 sha256；pip 全量哈希锁（`requirements/runtime.txt`）；NodeSource 密钥指纹为首次信任（TOFU，建议向 NodeSource 核实）；`chrome.zip` 不钉哈希（CfT 不发布校验和，且每日重钉），改为校验压缩包 CRC + `--version` + `/json/version` 与 pin 一致 |
| P2 #31、#32 | 已修复 | 层顺序调整后每日 Chrome bump 只重建 44 s（原 275 s）；构建上下文 79 MB → 0.9 MB |
| P2 #33 | 已修复 | 共享脚本 `console-ui.js`，`panel.js` 1009 → 271 行，`dashboard.html` 875 → 114 行；无需改 nginx |
| P2 #36–#38 | 已修复 | 文档中英同步；"0.2.0 之前" 更正为 0.1.5 |
| P3 | 绝大多数已修复 | 未处理：`cloneProfile` 与 `destroy()` 的竞争（profile.mjs）；性能表中仅做了 mux 提前返回、journal 字节计数、脚本 ETag/304、`privileges.sh` 跳过无变化的 chown、overlay 的 `ResizeObserver`；窗口锁的自适应退避**有意不做**（见 #1 根因：它降低崩溃率） |

### #1 根因

CI 自 11-18 起失败的不是网关逻辑，而是 **Chrome 158 的一个崩溃**：labwc 在窗口映射（map）时按 rc.xml 规则把窗口最大化，但当窗口已经和输出一样大、或者映射期间收到激活请求时，labwc 发出的 `maximized` configure **不带尺寸**；Chrome 158 据此把空窗口几何送进 `CHECK(!bounds.IsEmpty())`（`ui/ozone/platform/wayland/host/xdg_surface.cc`）——浏览器进程 SIGTRAP，网关只能报 `context connection closed`。官方构建不输出 CHECK 文本，所以日志里什么都没有。Chrome 157 不受影响。

本仓库里有两处会把窗口送到这条路上，都已改掉（`--start-maximized` 按要求保留）：

| 触发点 | 现象 | 修复 |
| --- | --- | --- |
| 控制台聚焦空上下文后立刻 `wlrctl toplevel focus` | 激活落在首个 configure 序列里（`context-window-close.mjs` 每轮 25–40% 崩溃） | `desktop.mjs`：开关"新窗口到前台"开启时不再请求抬升；关闭时等 `RAISE_SETTLE_MS`（0.5 秒）再抬 |
| `--start-maximized` + Playwright 每开一个新页面就发 `Browser.setWindowBounds`（1288×805） | Chrome 先请求最大化、窗口被 labwc 设成输出尺寸，随即被这个改尺寸撤销；首帧仍按最大化尺寸提交 → 窗口以输出尺寸映射（`context-hibernation.mjs` 约 90% 崩溃） | 网关对"刚见到的窗口"把客户端的 `Browser.setWindowBounds` 延后到 `RAISE_SETTLE_MS` 之后：主浏览器窗口在 `mux.mjs`（`settleWindow`），隔离 context 在 `context-session.mjs`（`settleFor`，含唤醒时 journal 回放的那条） |

- 复现：Chrome 158 镜像 + `--cpus=2`；Chrome 157 为 0。
- 修复后：`context-hibernation.mjs` 4 轮 × 2 个 Playwright CLI 全过（修复前 10 次里 9 次崩），`context-window-close.mjs` 24/24。
- 实验（各 32 轮，只做第一项修复时）：保留规则 + 现有窗口锁 2 次失败；延迟窗口锁 3 次；**去掉窗口锁 14 次**；去掉 rc.xml 的 Maximize 规则 5 次——所以窗口锁和 rc.xml 规则都保持原样。单独去掉 `--start-maximized` 或单独改写 profile 里保存的窗口状态都不够：前者仍被保存的 `maximized=true` 触发，后者仍被 flag 触发。
- CI 的这一步仍保留一次重试作为安全网（"重试后通过"记为警告），Chrome ≥ 159 后可删。

### 回归记录

端到端冒烟跑出并修掉了一个子代理引入的回归：#18 的 id 清理在 `Page.frameDetached` 时一律丢弃 frame id，但 `reason: 'swap'`（渲染进程替换，frame 仍在）之后新文档的 `Runtime.executionContextCreated` 会落到客户端不认识的 frame 上——原生恢复 `chrome://newtab/` 后 Playwright 的 utility world 丢失、`webmcp.tools()` 超时。现在只在 `reason: 'remove'` 时丢弃，并有单测覆盖。

## P1（5 条）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 1 | **Chrome 自动升级已静默卡死 8 天**（现网，GitHub API 实查）。[PR #10](https://github.com/agentene/browser/pull/10) 的 CI 自 11-18 起连续失败，[run #46](https://github.com/agentene/browser/actions/runs/45396286797) 在第一个冒烟步骤 27 秒即挂、其余 17 步被跳过；每日 cron 却一直"成功"，无人收到告警。main 仍钉 Chrome 157，158 的更新进不来。根因需看日志（需鉴权，审查时未确认） | [chrome-update.yaml:121-135](../.github/workflows/chrome-update.yaml#L121-L135) | 修 158 兼容性；`chrome-update` 增加"PR 的 check 失败即报错 / 开 issue"；冒烟步骤加 `continue-on-error` + 汇总门禁 |
| 2 | **3 处 `! cmd` 断言永远不会失败**：bash 的 `set -e` 对被 `!` 取反的命令不生效（已实测）。第 539 行是整套冒烟里**唯一**验证"凭据必须哈希落盘"的断言 | [ci.yaml:340](../.github/workflows/ci.yaml#L340) · [:539](../.github/workflows/ci.yaml#L539) · [:685](../.github/workflows/ci.yaml#L685) | 改为 `if cmd; then echo "::error::…"; exit 1; fi` |
| 3 | **`fill()` 填密码时覆盖层以明文广播**（默认 `text` 模式）：`focusMoved` 只由 `Input.*` 置位，脚本移动焦点后沿用上一个非敏感框的 1 秒缓存。已用仓库自带 fake chromium 复现；违背 README 第 224 行的承诺 | [input-overlay.mjs:406-417](../cdp-gateway/src/input-overlay.mjs#L406-L417) · [:499-505](../cdp-gateway/src/input-overlay.mjs#L499-L505) | 文本操作一律重新取页面事实（几何仍可缓存）；补 `fill()` 用例 |
| 4 | **`update-chrome-node.mjs <version>` 静默丢弃版本号**：`nodeFlagIdx` 为 -1 时条件恒排除 `args[0]`，结果改钉最新 Stable 并改写 4 个文件。这是硬规则 1 唯一允许的改 pin 途径 | [update-chrome-node.mjs:32-38](../update-chrome-node.mjs#L32-L38) | `const skip = nodeFlagIdx === -1 ? -1 : nodeFlagIdx + 1`；校验版本格式 |
| 5 | **模拟视口下指针纵向偏差约 270 DIP**：`toolbars` 只由非模拟目标测量，`t.emulated` 仅在网关观测到 `Emulation.setDeviceMetricsOverride` 时为真。Playwright 隔离上下文（默认 1280×720）全部命中。影响是视觉性的 | [input-overlay.mjs:139](../cdp-gateway/src/input-overlay.mjs#L139) · [:525-534](../cdp-gateway/src/input-overlay.mjs#L525-L534) | 用 `outerHeight − innerHeight` 判断模拟；`top` 未知时回退常量；写入前加上界 |

---

## P2（33 条）

### 安全边界（3）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 6 | **符号链接 + `..` 绕过 `CDP_FILE_DIRS`**：`realLocation()` 先 `path.resolve()` 再解析链接，与内核语义相反。允许目录里存在目录符号链接时，可读 `auth.json`（含会话签名密钥，可伪造登录）、可写任意目录。CDP 默认无 key 即开放 | [file-access.mjs:40-54](../cdp-gateway/src/file-access.mjs#L40-L54) | 按原始字符串逐级 `realpath`；剩余段含 `..` / `.` 即拒绝；测试改用字符串拼接 |
| 7 | **`ALLOWED_HOSTS` 的 IPv6 正则不要求冒号**，`cafe.de` 等纯十六进制域名被当作 IP 放行，DNS-rebinding 防护可绕过 | [nginx.sh:150](../entrypoint/lib/nginx.sh#L150) | `~^\[?[0-9a-f]*:[0-9a-f:.]+\]?$`；CI 加 `Host: cafe.de` 用例 |
| 8 | **登出只清 cookie**，无状态令牌最长 7 天内仍有效 | [auth-server/server.mjs:210-212](../auth-server/server.mjs#L210-L212) | 有界的已吊销 `sid` 集合，`logout` 时 `revoke(sid)` |

### 功能缺陷（7）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 9 | **`ALLOWED_HOSTS=*` 被 glob 展开成 `/` 下的目录名**，所有域名收到 421（已复现）；`PORT_FORWARDS` 是同一写法 | [nginx.sh:136](../entrypoint/lib/nginx.sh#L136) · [:93](../entrypoint/lib/nginx.sh#L93) | `read -r -a` 后遍历数组 |
| 10 | **X11 下 `picom`（或 PulseAudio）启动期早退只告警**，pid 留在监管数组 → 容器进入重启循环；只有 `desktop-background.sh` 做了摘除 | [display-x11.sh:86-88](../entrypoint/lib/display-x11.sh#L86-L88) · [audio.sh:15-18](../entrypoint/lib/audio.sh#L15-L18) | 抽 `drop_if_dead` 三处共用 |
| 11 | **`RUN_USER=0` + Selkies 超过 30 秒才应答 → 永久 502**：`chmod` 只在成功分支执行，socket 保持 `0755 root`，nobody worker 连不上 | [selkies.sh:41-47](../entrypoint/lib/selkies.sh#L41-L47) | socket 一出现就 `chmod`，与应答解耦 |
| 12 | **加载即 `alert()` 的页面永远无法唤醒**：restoring 阶段丢弃 `javascriptDialogOpening`，就绪探测阻塞 15 秒超时，每次都失败 | [context-session.mjs:282-286](../cdp-gateway/src/context-session.mjs#L282-L286) | 放行 `Page.javascriptDialogOpening/Closed` |
| 13 | **`ENABLE_CDP` / `ENABLE_SELKIES` / `ENABLE_HTTPS` 两端语义相反**：入口按 `= "true"`，网关与认证服务按 `!== 'false'`。`=1` 时入口不开 CDP 监听，控制台却仍显示浏览器操作 | [config.sh:86-87](../entrypoint/lib/config.sh#L86-L87) · [config.mjs:31](../cdp-gateway/src/config.mjs#L31) · [auth-server/server.mjs:52](../auth-server/server.mjs#L52) | 三个变量统一为 `true\|false` 严格校验 |
| 14 | **控制台订阅在首个 tick 完成前断开时无配对调用 `unwatchFront()`**，杀掉 overlay 正在用的 X11 前台监听，此后"窗口被遮住"的提示失效 | [console-live.mjs:235-250](../cdp-gateway/src/console-live.mjs#L235-L250) | 与 `input-overlay.mjs:614` 的守卫保持一致 |
| 15 | **创建 / 启动 / 聚焦浏览器失败时 UI 只显示泛化 502**，容量 / 启动的真实原因只在日志 | [routes-console.mjs:94](../cdp-gateway/src/routes-console.mjs#L94) · [http.mjs:30-35](../cdp-gateway/src/http.mjs#L30-L35) | 包成 `HttpError(409, err.message)`（wake / hibernate 已这么做） |

### 健壮性（5）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 16 | **`run()` / `output()` 无超时**：`wlrctl` / python 助手挂起 → 控制台 tick 链永不结束、设置队列可被卡死、`closeEmpty` 等待无上限进而阻塞整个 registry | [util.mjs:20-38](../cdp-gateway/src/util.mjs#L20-L38) · [contexts.mjs:193](../cdp-gateway/src/contexts.mjs#L193) | 加 5 秒 kill 定时；`holds` 等待加上限 |
| 17 | **网关没有 `unhandledRejection` 安全网**：一次 reject = 进程崩溃 = 容器重启 = 所有浏览器被 SIGKILL。已知悬空 promise 4 处 | [server.mjs:60-61](../cdp-gateway/src/server.mjs#L60-L61) · [mux.mjs:322](../cdp-gateway/src/mux.mjs#L322) / [568](../cdp-gateway/src/mux.mjs#L568) / [899](../cdp-gateway/src/mux.mjs#L899) · [routes-console.mjs:62](../cdp-gateway/src/routes-console.mjs#L62) | 补 `.catch`；加 `unhandledRejection` 记录器，`uncaughtException` 走有序关停 |
| 18 | **协议 id 映射表只增不删**（request / fetch / stream / frame / session / window），长会话内存无界增长（实测 1 万请求留 1 万对） | [context-protocol.mjs:60-76](../cdp-gateway/src/context-protocol.mjs#L60-L76) | 按 `loadingFinished` / `frameDetached` / `detachedFromTarget` 删表 |
| 19 | **`settings.json` 写入无 fsync；损坏后静默回退默认值**，UI 无提示，下次保存把原文件永久覆盖 | [settings-file.mjs:4-23](../cdp-gateway/src/settings-file.mjs#L4-L23) · [settings.mjs:89](../cdp-gateway/src/settings.mjs#L89) | fsync 文件与目录；坏文件改名 `.corrupt-<ts>`；`errors` 暴露到视图 |
| 20 | **就绪探测的 `curl` 无 `--max-time`**：服务"已监听但卡住"时启动永久挂起，`restart: always` 救不了 | [cdp-gateway.sh:75](../entrypoint/lib/cdp-gateway.sh#L75) · [auth.sh:44](../entrypoint/lib/auth.sh#L44) · [selkies.sh:42](../entrypoint/lib/selkies.sh#L42) | 四处加 `--max-time 2` |

### CI 发布流程（8）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 21 | **完整重跑后 `publish` 被静默跳过**：tag 已存在 → `release-tag` 空输出 → publish 条件为假，run 绿色但该版本没有镜像 | [ci.yaml:974-985](../.github/workflows/ci.yaml#L974-L985) · [:1051-1056](../.github/workflows/ci.yaml#L1051-L1056) | tag 指向本 commit 时重新输出 `kind` / `tag` |
| 22 | **发布检测只比较 `HEAD~1..HEAD`**：一次推送多个 commit 时 `VERSION` 变更被漏判，静默不发版 | [ci.yaml:938](../.github/workflows/ci.yaml#L938) · [:944](../.github/workflows/ci.yaml#L944) | 以 `github.event.before` 为基线 |
| 23 | **浮动 tag 无顺序保证**：并发 run、重跑旧 run、在旧 tag 上 dispatch 都会把 `latest` 拉回旧代码 | [ci.yaml:41-46](../.github/workflows/ci.yaml#L41-L46) · [:1156-1160](../.github/workflows/ci.yaml#L1156-L1160) | `publish` 加 job 级 concurrency；HEAD 落后 main 时只推不可变 tag |
| 24 | **发布的镜像不是被测镜像**：`publish` 依赖 GHA 缓存二次构建，缓存未命中时发布的是没跑过冒烟的新构建 | [ci.yaml:115-124](../.github/workflows/ci.yaml#L115-L124) vs [:1162-1171](../.github/workflows/ci.yaml#L1162-L1171) | verify 按摘要推临时 tag，publish 只改 tag |
| 25 | **Docker Hub 登录失败会阻断 GHCR 发布**（"GHCR always"不成立）；镜像列表只检查用户名、登录要求两者 | [ci.yaml:1119-1121](../.github/workflows/ci.yaml#L1119-L1121) · [:1132-1138](../.github/workflows/ci.yaml#L1132-L1138) | 条件统一；登录失败降级为 warning |
| 26 | **沙箱冒烟在日志里找不到任何标记时以空原因 `exit 0`**，跳过后续断言 | [ci.yaml:679-684](../.github/workflows/ci.yaml#L679-L684) | 原因为空即报错退出 |
| 27 | **单测跑在 runner 自带 Node**，不是镜像钉死的 26 | [ci.yaml:78-92](../.github/workflows/ci.yaml#L78-L92) | `setup-node`，版本从 Dockerfile 解析 |
| 28 | **`console-routing.py` 的 12 组非法路径只断言含 `"ERROR"` 且无超时**：校验回归后容器正常启动会挂到 60 分钟 | [console-routing.py:229-235](../.github/tests/console-routing.py#L229-L235) | 断言具体文案；`timeout=60` + 清理 |

### 供应链与构建（4）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 29 | **下载产物无完整性校验**：编译进镜像的 Selkies 源码包、3 个 wheel、`chrome.zip`、NodeSource 密钥都只靠 HTTPS + 版本号；pip 传递依赖未锁。而 swaybg 却有 sha256 — 标准不一致 | [Dockerfile:25](../Dockerfile#L25) · [:86](../Dockerfile#L86) · [:122](../Dockerfile#L122) · [:234-240](../Dockerfile#L234-L240) | 按 swaybg 写法加 sha256；pip `--require-hashes`；密钥校验指纹 |
| 30 | **Actions 全部是可变大版本 tag**，发布链路持有 Docker Hub 凭据和 `packages: write`，`create-pull-request` 还持有 PAT | [ci.yaml](../.github/workflows/ci.yaml) · [chrome-update.yaml](../.github/workflows/chrome-update.yaml) | 钉 commit SHA + Dependabot |
| 31 | **层顺序**：`CHROME_VERSION` 之后的所有层都不依赖 Chrome，每日 bump 却让 nginx / Selkies apt / pip / `npm ci` 全部重建（实测 2.5 分钟 vs 44 秒） | [Dockerfile:102-149](../Dockerfile#L102-L149) | Chrome 层移到 `npm ci` 之后；Selkies apt 显式加 4 个运行库 |
| 32 | **`.dockerignore` 漏掉 git 忽略的 scratch 目录**，审查时的检出里 `detect/` 有 77 MB，每次本地构建都发给 daemon | [.dockerignore](../.dockerignore) | 加 `detect`、`.playwright-cli`、`*.log`、test 目录 |

### 可维护性与文档（6）

| # | 问题 | 位置 | 修复要点 |
| --- | --- | --- | --- |
| 33 | **`panel.js` 与 `dashboard.html` 约 450–500 行逐字重复**（15 个函数相似度 ≥ 0.9），已出现漂移 | [panel.js](../cdp-gateway/panel.js) · [dashboard.html](../cdp-gateway/dashboard.html) | 抽成共享脚本（同 `settings-ui.js` 的注入方式） |
| 34 | **`ci.yaml` 内联脚本大量复制**：CDP 引导约 8 份、cookie 脚本 5 份、就绪循环 18–20 份，且 `send()` 无超时 | [ci.yaml:206-236](../.github/workflows/ci.yaml#L206-L236) · [:741-790](../.github/workflows/ci.yaml#L741-L790) | 抽 `.github/tests/lib/cdp.mjs` 与 `smoke-lib.sh` |
| 35 | **测试 harness 多份漂移**：Python `docker()` 失败时吞掉 stderr、`wait_for` 三种实现；mjs `listing()` 三份超时不一 | [settings.py:18-19](../.github/tests/settings.py#L18-L19) · [console-restart.py:19-28](../.github/tests/console-restart.py#L19-L28) | 合并为 `lib.py` / `lib.mjs` |
| 36 | **`update-chrome-node.mjs` 逐文件写入非事务**：中途 `die` 留下两新两旧；`--node` 缺值被静默忽略 | [update-chrome-node.mjs:147-172](../update-chrome-node.mjs#L147-L172) | 两阶段（全部校验后统一写入）；校验 `--node` 参数 |
| 37 | **`brand-selkies.py` 4 处 `replace` 改不到也不报错**，Selkies 升级后品牌化静默失效 | [brand-selkies.py:21-25](../patches/brand-selkies.py#L21-L25) | 替换前断言原文存在 |
| 38 | **文档事实性错误**：README 称"单阶段 Dockerfile"（实为 3 个 stage）、"0.2.0 之前默认 root"（0.2.0 不存在）；SECURITY.md 建议一个不存在的镜像 tag 格式；CONTRIBUTING 称"CI 运行的正是这些检查"但漏了 4 项 | [README.md:600](../README.md#L600) · [:454](../README.md#L454) · [SECURITY.md:5](../SECURITY.md#L5) · [CONTRIBUTING.md:14](../CONTRIBUTING.md#L14) | 逐条更正，中英文同步 |

---

## P3（按区域）

### 网关 — 逻辑与健壮性

- `Network.RequestId` 与 `Fetch.RequestId` 被当成两种 kind，唤醒后同一请求出现两个逻辑 id — [context-protocol.mjs:12-13](../cdp-gateway/src/context-protocol.mjs#L12-L13)
- journal 残留的 `Browser.setWindowBounds` 在窗口关闭后让每次唤醒都失败 — [context-session.mjs:349-353](../cdp-gateway/src/context-session.mjs#L349-L353)
- 客户端使用 ≥ 1e9 的消息 id 且在途时与内部命令撞 id（Playwright 不会触发） — [mux.mjs:206-209](../cdp-gateway/src/mux.mjs#L206-L209)
- `makeRoom` 遇到挂起的候选各等 15 秒并把整个 create 带崩 — [contexts.mjs:422-437](../cdp-gateway/src/contexts.mjs#L422-L437)
- `cloneProfile` 失败后其余并发拷贝仍在跑，可能与 `destroy()` 的 `rm` 竞争 — [profile.mjs:48-61](../cdp-gateway/src/profile.mjs#L48-L61)
- `restoreTabs` 原生路径成功后清 marker 的 `evaluate` 没有 `.catch` — [context-restore.mjs:135-137](../cdp-gateway/src/context-restore.mjs#L135-L137)
- X11 前台监视进程异常退出后不重启，stderr 被丢弃 — [desktop.mjs:47-69](../cdp-gateway/src/desktop.mjs#L47-L69)
- `Page.startScreencast` 持续失败时每秒无退避重试、无日志 — [screencast.mjs:41-59](../cdp-gateway/src/screencast.mjs#L41-L59)
- `decodeURIComponent` 遇畸形编码返回 502 而非 400；过期逻辑 id 关标签返回 502 而非 404 — [routes-console.mjs:114](../cdp-gateway/src/routes-console.mjs#L114)
- 容量下调时正在 `hibernating` 的浏览器不计入 sleeper，可绕过删除确认 — [settings.mjs:95-98](../cdp-gateway/src/settings.mjs#L95-L98)
- 重启 90 秒超时后按钮永久禁用（`settingsBusy` / `restarting` 未复位） — [panel.js:468](../cdp-gateway/panel.js#L468)

### 网关 — UI

- overlay.js 缺 `why:'behind'` 文案，"被遮住的窗口"被说成"后台标签页" — [overlay.js:44-48](../cdp-gateway/overlay.js#L44-L48)
- `button` / `clickCount` 未清洗进入 op（现状无漏洞，纵深防御） — [input-overlay.mjs:153-157](../cdp-gateway/src/input-overlay.mjs#L153-L157)
- `PAGE_FACTS` 在页面主世界执行，可被页面侦测 — [input-overlay.mjs:520](../cdp-gateway/src/input-overlay.mjs#L520)
- overlay 的 `screen` 尺寸可能过期；`object-fit: cover` 被当作 contain — [overlay.js:207](../cdp-gateway/overlay.js#L207)
- 键映射边角：`Dead` / `Unidentified` 显示为键帽，AltGr 文本丢失 — [input-overlay.mjs:96-111](../cdp-gateway/src/input-overlay.mjs#L96-L111)
- 可访问性：overlay 缺 `aria-hidden`（读屏会念出 AI 输入），侧栏把手是不可聚焦的 `div` — [overlay.js:66-68](../cdp-gateway/overlay.js#L66-L68) · [panel.js:288](../cdp-gateway/panel.js#L288)
- 无 `<title>` 时 `observe(null)` 抛错，侧栏不挂载 — [panel.js:1005](../cdp-gateway/panel.js#L1005)
- `fillCard` 注释称"只改变化部分"，实际每 tick 重写 chip / meta / aria-label — [panel.js:761](../cdp-gateway/panel.js#L761)
- `settingNextStart` 分支不可达 — [settings-ui.js:125-131](../cdp-gateway/settings-ui.js#L125-L131)

### 认证服务

- 500 把内部错误原文（含路径）返回客户端 — [server.mjs:283-284](../auth-server/server.mjs#L283-L284)
- `save()` 无 fsync — [store.mjs:123-136](../auth-server/src/store.mjs#L123-L136)
- `PUT /api/apikey` 缺 `apiKey` 字段即删除 key — [server.mjs:239](../auth-server/server.mjs#L239)
- SIGTERM 时 `server.close` 回调在连接残留时永不触发 — [server.mjs:301-304](../auth-server/server.mjs#L301-L304)
- `page.html` 硬编码凭据文件路径；`ZH_ERRORS` 按英文前缀匹配且两份内容不同 — [page.html:251](../auth-server/page.html#L251)

### entrypoint

- `PORT_FORWARDS` 目标只校验含 `:`（`peer:80;}` 可注入配置，服务起来后才失败）；`LISTEN_ADDR=1.2.3.4:5` 通过校验 — [nginx.sh:101-109](../entrypoint/lib/nginx.sh#L101-L109)
- 多处"失败必须中止"的写入 / 账号合成未检查退出码 — [chromium.sh:336](../entrypoint/lib/chromium.sh#L336) · [privileges.sh:51-56](../entrypoint/lib/privileges.sh#L51-L56)
- `setpriv --groups` 替换整个附加组集合，Dockerfile 的 `-G users` 是死配置 — [privileges.sh:98-102](../entrypoint/lib/privileges.sh#L98-L102)
- `openssl pkey` 遇加密私钥会交互式要口令；healthcheck 最坏 6 秒 > `timeout: 5s` — [tls.sh:18](../entrypoint/lib/tls.sh#L18) · [compose.yaml:208](../compose.yaml#L208)
- 停止钩子 `timeout 8` + 2 秒宽限正好等于 docker 默认的 10 秒 — [cdp-gateway.sh:89-94](../entrypoint/lib/cdp-gateway.sh#L89-L94)
- `settings.sh` 的"已忽略"告警缺 `DESKTOP_RAISE_NEW_WINDOWS`；`die` 时快照文件残留 — [settings.sh:25](../entrypoint/lib/settings.sh#L25)
- `chromium-seed-prefs.py` 非原子写 Preferences，写一半被杀则静默丢掉全部偏好 — [chromium-seed-prefs.py:14-27](../entrypoint/helpers/chromium-seed-prefs.py#L14-L27)

### CI / 构建

- 隐式跨步骤依赖：auth 冒烟挂载前一步安装的 Playwright 目录 — [ci.yaml:589](../.github/workflows/ci.yaml#L589) · [webrtc-revocation.mjs:7](../.github/tests/webrtc-revocation.mjs#L7)
- cron 配置 02:26 UTC，实际 09:58–12:43 才触发 — [chrome-update.yaml:30](../.github/workflows/chrome-update.yaml#L30)
- feed 返回的版本号直接 `${{ }}` 内插进 `run:` — [chrome-update.yaml:86](../.github/workflows/chrome-update.yaml#L86)
- 只变 Node 大版本时 PR 标题 / 正文与实际（不发布）不符 — [chrome-update.yaml:96](../.github/workflows/chrome-update.yaml#L96)
- VERSION lint 用 `grep -q`，多一行垃圾也通过 — [ci.yaml:75](../.github/workflows/ci.yaml#L75)
- `web-session-revocation.mjs` 用一个 10 秒预算覆盖整个脚本 — [:13](../.github/tests/web-session-revocation.mjs#L13)
- `checkout` 未设 `persist-credentials: false`；Playwright CLI 安装无 lockfile — [ci.yaml:131](../.github/workflows/ci.yaml#L131)
- Compose 需 ≥ 2.24（`!reset`）但未声明；`TZ` 列为 build arg 但 compose 不转发 — [compose.host.yaml:32](../compose.host.yaml#L32)
- 构建期 Chrome 15 秒超时后的报错不可读；`brand-selkies.py` 依赖的 Pillow 是隐式传递依赖 — [Dockerfile:139-141](../Dockerfile#L139-L141)
- `webgl-renderer-probe.mjs` 用 `includes("101")` 判断握手，失败路径不关标签页 — [:30](../examples/webgl-renderer-probe.mjs#L30)

### 注释 / 死代码 / 文档

- 死代码：`CONNECTING`、`intEnv`、`capabilities.gpuDevice`（随每次视图下发但无人读）、`broadcast()` 的 `to` 参数、互相复制的死选择器 — [pipe.mjs:35](../cdp-gateway/src/pipe.mjs#L35) · [config.mjs:12](../cdp-gateway/src/config.mjs#L12) · [settings.mjs:19](../cdp-gateway/src/settings.mjs#L19)
- 模块地图 / 路由表漏项：`gateway.mjs` 模块表缺 `version.mjs`、`settings-*.mjs`；`routes-console.mjs` 缺 `wake|hibernate`
- 陈旧注释：[chromium.sh:145](../entrypoint/lib/chromium.sh#L145)（默认早已是 wayland）、[supervisor.sh:51-53](../entrypoint/lib/supervisor.sh#L51-L53)（`wait -n` 行为描述不对）、[Dockerfile:264](../Dockerfile#L264)（Selkies "bound to loopback"）、[.hadolint.yaml:1](../.hadolint.yaml#L1)（给出的命令没挂载配置）
- 未文档化的 knob：`XDG_RUNTIME_DIR` / `PULSE_*` 可被覆盖但无文档；`CHROME_BIN` 不在两份 README；`.env.example` 缺 `AUTH_SETUP_CODE`

---

## 性能优化（非缺陷，按收益排序）

| 位置 | 现状 | 建议 | 收益 |
| --- | --- | --- | --- |
| [window-lock.sh:32-36](../entrypoint/helpers/window-lock.sh#L32-L36) + [desktop.mjs:31](../cdp-gateway/src/desktop.mjs#L31) | Wayland 下有窗口时每 0.3 秒 2 个 `wlrctl`（常驻），控制台连着时另有两处各自每秒再 spawn | 事件驱动或自适应退避；缓存下沉到 `desktop.mjs` 共用 | 约 1–2% 核常驻开销 |
| [mux.mjs:815-823](../cdp-gateway/src/mux.mjs#L815-L823) | 上下文浏览器的每个回复做 5 个标记的全帧扫描 | 已匹配 pending 且方法不在 `READ_CONTEXT_REPLIES` 即返回 | 大帧成本 5×O(n) → 0 |
| [context-journal.mjs:102-103](../cdp-gateway/src/context-journal.mjs#L102-L103) | 每次 evaluate 回包全量序列化 journal 只为算字节 | 增量维护字节数 | 实测 1.8 ms/次 → 0 |
| [respond.mjs:53](../cdp-gateway/src/respond.mjs#L53) | 静态脚本一律 `no-store` | `no-cache` + ETag，或 `?v=` + `immutable` | 每次页面加载省约 100 KB |
| [ci.yaml](../.github/workflows/ci.yaml#L106-L905) `verify` | 18 个冒烟步骤串行（实测 977 秒，hibernation 占 51%） | 构建一次 + 4 路 matrix | 墙钟约 16 → 7–8 分钟 |
| Chrome bump 路径 | PR 与 main 各跑一遍完整 verify（树相同） | 复用已合并 PR 的绿色结果 | 每天省 30–40 分钟 runner |
| [privileges.sh:112](../entrypoint/lib/privileges.sh#L112) | 每次 restart 递归 chown 整个 profile | 属主已匹配时跳过 | 大 profile 省数秒 |
| [console-live.mjs:105-109](../cdp-gateway/src/console-live.mjs#L105-L109) | 每秒重建并两次序列化 `settingsView()` 仅为比对 | 由 `update()` 主动推送 | 小幅 CPU / GC |
| [overlay.js:291](../cdp-gateway/overlay.js#L291) · [:557](../cdp-gateway/overlay.js#L557) | 滚动时每 33 ms 新建动画节点；`setInterval` 轮询布局 | 复用节点；`ResizeObserver` | DOM churn |

---

## 建议修复顺序

| 批次 | 内容 |
| --- | --- |
| **立即** | #1 查 run #46 日志修 Chrome 158 并加告警 · #2 `! cmd` 断言 · #3 密码明文 |
| **第一批**（每项一两行） | #4 位置参数 · #6 `file-access` · #7 / #9 nginx 正则与 glob · #10 `drop_if_dead` · #11 chmod · #13 `ENABLE_*` 校验 · #14 `unwatchFront` · #16 超时 · #17 安全网 · #20 `--max-time` |
| **第二批** | #21–25 CI 发布链路 · #19 settings fsync · #8 登出吊销 · #18 映射表清理 · #12 对话框事件 · #5 模拟视口几何 · #15 错误文案 |
| **第三批** | 性能表前 4 项 · #33 / #34 去重 · #26–28 / #35 CI 测试加固 |
| **第四批** | #29–32 供应链与构建 · #36–38 文档与脚本 · P3 |

---

## 经核实扎实的部分

审查中同样确认了以下方面没有问题，修复时无需改动：

- **profile 克隆**只用 `copyFile` + FICLONE，排除锁文件与缓存，无硬链接风险；**删除路径**全部来自单调计数器，不可能逃出上下文目录。
- **并发控制**：create / wake / hibernate / 设置写入共用一把锁；主浏览器按需启动是单飞的；删除列表的确认哈希绑定精确的受害者列表。
- **网关核心**：mux 各类竞态闭合、pipe 分帧正确（半帧 / NUL / 嵌套 sessionId）、每帧恰好一次 parse + 一次 stringify、1369 个畸形 request-target 无一逃出。
- **Web 安全**：CSRF 双层防护（`X-CDP-Console` 自定义头 + nginx 同源校验）、Origin 比对使用带端口的 `$http_host`、慢订阅者会被断开、UI 外部数据全部走 `textContent`。
- **认证服务**：scrypt N=16384、常量时间比较、错误用户名也走哈希、请求路径归一化、体积与 Content-Type 限制、429 限流、坏文件 fail-closed。
- **CI**：job 级最小权限、无 `pull_request_target`、secret 经 env 传递、无不可信输入插值；测试的反空过检查到位（Wayland 像素、`framesDecoded > 0`、revision 冲突）。
- **文档**：版本钉在 Dockerfile / compose / 两份 README 四处一致；中英文 README 逐节对称（45 个标题、101 行表格、40 个代码块）；`config.sh` 的每个 knob 在两份 README 和 compose 里都有。
