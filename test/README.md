# 测试目录

AC-UST 是无依赖的纯 JS Chrome/Edge 扩展,测试分两层,各自职责清晰:

## 分层策略

| 层级 | 谁负责 | 工具 | 用途 |
|------|--------|------|------|
| 代码层(单元/逻辑) | 开发者(自动化) | Node + mock chrome API | 验证 popup.js / background.js 的逻辑分支正确性 |
| 浏览器层(端到端) | **用户手动** | Edge + 真实 AC 页面 | 验证扩展在真实环境的行为(灯转色、闹钟、PWM 循环) |

**浏览器层验证由用户在 Edge 中手动进行**,因为:
- 需要真实 HKUST 账号登录 AC 页面(`https://w5.ab.ust.hk/njggt/app/*`)
- MV3 service worker 在自动化 headed 浏览器中行为不稳定
- 实际 PWM 切换涉及主世界点击 + AntD 弹窗,自动化模拟脆弱

## 测试脚本

### `run-all.mjs`(全量入口,任何改动后必跑)

**用途**:一条命令按序跑完所有可自动化门禁;某项失败不阻断其余项,最后汇总并以非零退出码收场。PASS 时各显示一行摘要,FAIL 时显示末尾 40 行现场。

```bash
# 日常改动后(源码档,不触碰 dist/):图标 + 架构 + 文档 + 单元 + Picker E2E(源码)
node test/run-all.mjs

# 候选冻结 / 发版前(完整档):上述全部 + build.sh + Picker E2E(dist/content.js)
node test/run-all.mjs --with-build
```

环境受限的项仍按需手跑(见下文):`xvfb-run -a node test/e2e-background-timer.cjs`、桌面 E2E(`e2e-verify.cjs` / `e2e-background-repair.cjs`)、外网冒烟(`weather-live-smoke.cjs`)。

### `verify-fix.mjs`(代码层,日常 CI 用)

**用途**:用 mock chrome API 模拟用户场景,验证 popup.js「召唤医生」面板的自动修复尝试逻辑。

**前置条件**:
- Node.js 20（在仓库根目录运行 `nvm install && nvm use`）
- 不需要任何 npm install,纯 Node 内置模块
- 已运行 `bash ./build.sh` 生成 `dist/` 与商店 ZIP

**运行**:
```bash
node test/verify-fix.mjs
```

**验证内容**:
- 用例 1–4：popup「召唤医生」的 `nextTriggerAt` 自动修复尝试与 Service Worker 降级行为
- 用例 5–8：i18n 包体、冷气余额解析与 PWM 可用时间估算、跨设备相位同步、页面定时器解析与采纳、popup 布局防回归（CSS 禁 vw/vh，popup 固定为 250px 并保留固定 gutter，静态网页预览在窄窗口整体等比缩放）
- popup 的界面字号限制在 8–16px：主界面为 16px，固定标签页提醒为 12px，版本元信息为 10px；元素间距统一收敛为可见边界之间的 8px 或 16px；1px 边框组件使用 7px/15px CSS padding 补偿，输入框外边距为 0，运行时段时钟指示器为 16px 且自身内边距为 0，运行时段和间隔时长输入框为 32px 标准高度，同一行文字与输入框垂直居中
- 状态文字与倒计时、状态卡片与设置卡片、设置卡片与页脚边界均使用 8px 间距；页脚 8px 外间距叠加 8px 顶部内边距，使卡片边界到页脚内容保持 16px
- 拨杆与「召唤医生」按钮的扩大命中区采用绝对定位伪元素，不参与布局；设置头、拨杆区域和运行时段标签不使用透明 `min-height` 撑开可见线框距离
- “循环定时”标题及同栏拨杆到设置卡上方外框线、下方分隔线的可见距离均为 16px
- 运行时段行的输入框到上方标题分隔线、下方运行时段分隔线均为 16px；文字、拨杆和输入框保持同一中心线，因此各自上下距离对称
- “开启时长（分钟）”一行到上方运行时段分隔线、“关闭时长（分钟）”一行到下方提示分隔线均为 16px；每行标签和 32px 输入框的水平中轴线一致
- 运行时段拨杆、标签、`#activeHoursStart`、破折号和 `#activeHoursEnd` 保持同一行，不再显示独立的“运行中/休眠中”徽标；PWM 与运行时段共用 `36×20px` 拨杆，内部圆形滑块直径统一为 16px；普通 HTTP 静态预览默认展示可交互的 PWM 开启状态，窗口窄于插件自然宽度时缩放完整界面而不重排
- 运行时段标签到开始时间、开始时间到破折号、破折号到结束时间的三段水平间距均为 16px
- 开启/关闭间隔时长上下排布：上行是开启时长，下行是关闭时长，每行标签与 32px 输入框同行
- 开启/关闭时长每行的文字对齐运行时段文字（跳过拨杆占位），三个输入框统一为 5rem 并复用共享 Grid 列，时长输入框与结束时间框左对齐
- 用例 9–10：单一 ON 点击链路、每次点击后等待 10 秒、所有读写只选择完整 URL 精确等于 AC home 的标签、其他 UST 页面不作为初始操作目标、首次开机未确认时由统一函数刷新或回到 home 并有限递归一次、OFF 零点击以及 ON→OFF 前的定时器证明
- 用例 11：`Power-off after` 写入时才把浮点持续时长向上对齐到整分钟绝对截止时间；写入后按 `10/15/20` 秒间隔在新鲜页面确认同一 `HH:MM`，页面证明、PWM alarm 与 popup 倒计时共用该截止时间，失败重试、过期闹钟恢复、时钟修复与手动开机都不得绕过确认
- 用例 14：医生检查报告始终分开显示智能自动 ON 的页面安全定时器重试和独立 OFF 页面定时器重试；两条通道分别覆盖 active、inactive、missing alarm 与 mismatch，typed marker 错位必须判红，`pageTimerRetryMinutes` 仅表示 OFF 通道的目标关机分钟数
- 用例 15：Service Worker 后台异常按串行写链保存到本机环形日志，并发追加不丢失且只保留最新 50 条；URL/邮箱脱敏、消息截断、写入失败隔离，popup 仅按新到旧并入当前构建以来最新 5 条，并拒绝构建前、未来与非法时间戳记录
- 用例 16：运行时段作为循环定时与智能控制共用的独立门禁，覆盖 `[start,end)` 真值表、模式选择保留、循环立即恢复、智能半点延后、自动 ON/运行闹钟最终竞态复检、退出时页面定时器安全停机、停用状态下独立编辑无关机副作用，以及启动、同步、看门狗、医生修复尝试和 popup 暂停态旁路；popup 不得直接创建运行闹钟，自动修复只委派后台
- 余额链路：`billing-helpers.js` 先于 `content.js` 注入；内容脚本只从 `Air Conditioning Balance` 区块的 `.ant-progress-text` 读取当前分钟数，拒绝把周期总额当成余额，并随现有状态响应返回；预计标签与日期时间分两行，今明两日显示“今天／明天”和“Today／Tomorrow”，之后显示月日；预计墙钟可用时间不超过 24 小时时同时使用警示符号、颜色和无障碍文案提醒

`test/fixtures/power-off-after-states.json` 是从真实页面 DOM 样本提取的脱敏 fixture：已设定时 `.ant-picker input` 的 `value/title` 都是 `HH:MM` 且 AC 为 ON；页面关机后两者清空且 AC 为 OFF。它锁定 content script 的读取依据，不含账号、房间或余额信息。

每次修改 popup.js 诊断逻辑或 background.js 自愈路径后,都应先跑这个测试再 commit。

### `verify-icon.py`(图标契约,涉及图标时跑)

**用途**:校验五个扩展图标的契约,纯 Python 标准库,无需 Node。

**验证内容**:
- 16/24/32/48/128 均为原生尺寸的 8-bit RGBA PNG,签名与 CRC 有效
- 16px 母版调色板硬边、满画布、雪花+循环箭头可辨识
- 48/128 与 24/32 母版精确最近邻一致(即 `tools/scale-pixil-logo.py` 的产物)
- `popup.html` 只引用 `icons/` 下真实存在的图标文件

**运行**:
```bash
python3 test/verify-icon.py
```

修改或重画任何 `icons/` 文件后,先重跑 `python3 tools/scale-pixil-logo.py` 再跑本测试。

### `e2e-verify.cjs`(浏览器层,**手动触发**)

**用途**:用 Playwright 启动系统 Chrome/Edge + 加载 dist/ 扩展,模拟用户点击「召唤医生」按钮,读取真实报告。这是 evaluator 友好的"实际扩展中验证"路径,但**需要桌面图形环境**,CI 中无法跑。

**前置条件**:
- `npm install playwright`(临时安装,不入 package.json)
- 桌面环境(headed Chrome/Edge 可启动,headless 模式 MV3 行为异常)
- 系统已装 Chrome 或 Edge
- **WSL2 额外依赖**(2026-08-16 实证):系统缺 `libnspr4/libnss3/libasound` 时,
把 noble 版 deb 提取出的库放 `.test-profile/libs/extracted/`(已忽略),运行时先
`export LD_LIBRARY_PATH="$PWD/.test-profile/libs/extracted/usr/lib/x86_64-linux-
gnu:$LD_LIBRARY_PATH"`;不装 questing 等更新版本包(报 `GLIBC_2.43 not found`)。
缺库时运行可能无任何输出直接退出,先查库路径再怀疑脚本。

**运行**:
```bash
npm install playwright --no-save
node test/e2e-verify.cjs
```

**注意**:
- 会启动真实浏览器窗口
- 测试 profile 在 `.test-profile/`(自动清理)
- 测试结束自动关闭 Edge

### `e2e-background-repair.cjs`（构建后 Worker 聚焦回归）

**用途**：真实加载 `dist/`，从扩展页面发送 `ensureDiagnostics`，稳定触发智能 ON
不可信时钟的 `repairScheduleClock()` 重绑定路径；同时校验运行中的 Service Worker
与 `dist/background.js` 字节哈希一致，并确认 response、Worker console/error 与
`ac_diagnostic_log` 均不再出现 `Assignment to constant variable.`。

前置条件与 WSL2 `LD_LIBRARY_PATH` 要求同 `e2e-verify.cjs`。该脚本不需要真实账号，
使用精确 AC home URL 的本地 fixture 确认 OFF 状态，完成后自动关闭浏览器并删除临时 profile。

### 后台无打扰回归（本地夹具，不连接真实空调）

- `node test/e2e-picker-ok.cjs`：执行实际 `content.js`，覆盖 OK 启用/歧义/节点替换，以及每秒调度和动画帧暂停的确定性模拟；未关闭下拉层仍必须失败。
- `xvfb-run -a node test/e2e-background-timer.cjs`：在独立虚拟显示和临时 profile 中加载源码扩展；也可传 `dist` 验证最终构建。保留 Chrome 默认后台节流，覆盖其他活动标签、最小化和 OK 拒绝；同时核对真实 Worker 哈希、后台提交、独立页面读回、窗口/标签状态及用户输入不变。
- Playwright 不拦截扩展新 target 的首次导航，因此测试先加载本地扩展资源再非活动导航到 home 夹具；所有 HTTP 请求在本地响应，生产代码的每次 create 必须明确 `active:false`。导航接管仅存在于测试，不能以此证明学校服务器或真实 React 实现的全部行为。
- `verify-fix.mjs` 的 9N/9O 与 17B–17I 另外覆盖生产写入函数的焦点 API 记录、创建失败、URL 漂移、丢弃/关闭、revision/截止失效、有限重试和提前登记回收。
- `background-arm-cases.mjs` 随主回归执行，动态验证同页 ON/状态、补设固定截止、失败与异常回收；17J 验证预布防不提前一分钟回收。后台 E2E 另含 OFF→同页 ON→服务器清空定时器→补设的完整本地模拟链。
- Xvfb 没有窗口管理器时最小化场景会明确 SKIP，不能把其余通过项写成最小化已实测。
- 可在扩展路径后再传 Openbox 可执行路径（如 `.test-profile/window-manager/extracted/usr/bin/openbox`），并把相邻 `usr/lib/x86_64-linux-gnu` 加入 `LD_LIBRARY_PATH`。脚本负责启动/回收这个隔离窗口管理器；指定后最小化不成功会失败而非跳过。只在独立 Xvfb 显示中使用该参数。
- 上述结果不等于真实 Windows 遮挡策略、浏览器冻结或下一次半点空调运行已验收；真实环境仍按下列清单核对。

### `tools/stability-watch.mjs`（长期稳定性巡检，三大核心功能）

**用途**：自动记录插件长期运行是否稳定，覆盖循环模式（`ac-pwm`）、智能模式（`ac-smart`）、限时运行（`activeHours`/`ac-active-boundary`）三个核心功能与平台结构（零闹钟、双驱动、看门狗、SW 崩溃、诊断突发）。判定内核 `tools/stability-rules.mjs` 是纯函数（无 chrome/DOM/网络），夹具 `test/stability-rules-cases.mjs` 随 `verify-fix.mjs` 主回归执行；采样客户端 `tools/cdp-min.mjs` 零依赖手搓 WebSocket（Node 20 无全局 WebSocket）。

```bash
# 采一份快照并判定（默认 CDP 直连本地浏览器 SW）
node tools/stability-watch.mjs sample

# 持续巡检：每 5 分钟一份，Ctrl-C 收尾并自动出报告
node tools/stability-watch.mjs watch --interval 300

# 汇总最近 24h 账本；--release-gate 给发布判据（退出码 0 可推 / 1 不可推 / 3 证据不足）
node tools/stability-watch.mjs report --hours 24 --release-gate

# 规则引擎自检（不连浏览器）
node tools/stability-watch.mjs self-test
```

- **活采（CDP）**：浏览器需在 `chrome://inspect/#remote-debugging`（Edge 是 `edge://inspect`）打开远程调试。端口从 `~/.config/*/DevToolsActivePort` 自动发现，回退 9222（`--port` 覆盖）。多个扩展都有 `background.js` SW 时用 `--extension-id <32位ID>` 点名。探针只读 `chrome.storage.local`（`ac_schedule`/`ac_diagnostic_log`）与 `chrome.alarms.getAll()`，顺带取浏览器本地墙上时钟（限时运行按浏览器时区判断）。
- **离线快照**：`--source file --file <json>` 接受 LevelDB 取证导出（`ac_schedule`/`ac_diagnostic_log` 键）或 CDP 形状直采 JSON。离线看不到活动闹钟，闹钟类检查降级为 unknown（**看不到 ≠ 坏**，跨设备无本地真相一律放行）。
- **账本**：默认 `.test-tmp/stability/samples-YYYYMMDD.jsonl`（gitignore 已忽略，`--store` 可改）。采集失败记 `collector-error`，不进插件健康度分母，但进报告的证据完整率——探针挂了不冤枉插件，插件坏了也逃不过 `report`。
- **判据口径**：结构类 warn（缺闹钟、过期触发、保险丝失效等）标 sticky，同一 code 连续两份快照出现才升级 error——45s 确认轮询、5min 看门狗自愈都允许单份快照 warn；诊断事件按增量计，首份快照只建基线。
- **发布判据三档**：`pass`（无 error、证据链完整、样本 ≥12 份且 2h 内有新采样）/ `fail`（有 error 级事件或最新快照仍红）/ `inconclusive`（样本不足或成功率 <80%——不算过，重采就是）。
- 手动触发为主（需要浏览器挂着自己跑），不与 `run-all.mjs` 门禁链式挂钩；规则引擎的正确性由主回归的 63 条夹具保证。

### `tools/clean-releases.py`（releases/ 定期清理）

**用途**：`build.sh` 每个版本都往 `releases/` 落一个 `ac-ust-v<semver>.zip`，不清会无限堆积（2026-09-20 实测已 52 个、12MB）。ZIP 全部被 `.gitignore` 的 `*.zip` 排除、不进 Git；历史版本 SHA-256 已归档在规划三件套的 progress 归档里，哈希可查、二进制不必留。策略 = **按 semver 数值排序保留最近 3 版**，`build.sh` 打包成功后自动执行，也可手动跑（VS Code 任务 `AC-UST: Clean releases (WSL)`）。

```bash
python3 tools/clean-releases.py --keep 3      # 默认策略（build.sh 自动档同参数）
python3 tools/clean-releases.py --dry-run     # 只列将删清单，不动文件
python3 tools/clean-releases.py --keep 5      # 想多留几版
```

- **数值排序**：`v0.9.10 > v0.9.2`（字典序会判反），只认严格三段 `ac-ust-v<x.y.z>.zip`。
- **安全边界**：只删上述形状的文件；未识别文件名（如 `-beta`、`notes.txt`）与 `README.md` 一律列出但不删；`--protect` 指定版本与 manifest.json 当前版本的 ZIP 永远保留（build.sh 用前者传刚打好的版本，双保险）。
- 不在 `run-all.mjs` 门禁链里：它会改文件系统状态，是维护动作而非测试。

### `tools/longrun-mcp.mjs`（两天级全功能 soak，Chrome MCP 执行面）

**用途**：持续 ≥48h 的场景化稳定性测试，覆盖循环模式 / 智能模式 / 限时运行三大功能的**配合**（相位翻转、23:00 边界暂停、08:00 边界重开、跨模式切换、SW 重启恢复、页读采纳）+ 平台结构（看门狗、徽标、天气轮询）。被测对象 = 外侧浏览器里 Load Unpacked 的 **dist 构建**（用户真机插件）；`init` 有 **dist 硬门禁**：dist 缺失或版本 ≠ 源码时拒绝锚定（exit 1），通过后把 dist 版本钉为 `expectedVersion`，活体探针版本不符直接判 fail。纯逻辑夹具 `test/longrun-mcp-cases.mjs`（19 条：阶段时钟窗 / 跨阶段核对 / 注入契约）随 `verify-fix.mjs` 主回归执行。

```bash
node tools/longrun-mcp.mjs init                   # 模板 test/longrun-scenario.json → 锚定 .test-tmp/longrun/scenario.json
node tools/longrun-mcp.mjs probe                  # 打印 MCP 探针（在扩展 SW 上 evaluate_script）
node tools/longrun-mcp.mjs record <file.json>     # MCP 探针输出上账（与 watch 同一本账本、同一记录语义）
node tools/longrun-mcp.mjs phase                  # 当前阶段执行单（期望 + MCP 注入片段）
node tools/longrun-mcp.mjs report --release-gate  # 阶段/驱动覆盖 + 跨阶段违例 + soak 判据（退出码 0/1/3）
```

- **场景**：`test/longrun-scenario.json` 五个时钟锚定阶段（Day1 智能 → 深夜限时边界 → Day2 循环 → 深夜切回智能 + 压力注入 → Day3 晨边界重开）；`requireDrivers: [smart, pwm]` + 阶段覆盖缺一不可判过。
- **注入走 sync 通道**：配置变更（切驱动、启停限时运行、写陈旧学习态）一律写 `chrome.storage.sync` 的 `ac_schedule_sync`（`schemaVersion: 1`，`syncedAt` 取 +60s 避开自回环抑制）。**不要**直接写 `storage.local`：onChanged 的 local 分支故意只同步内存、不重排闹钟（防 runPwmStep 写盘抖动），local 注入会静默失效——2026-09-20 实测踩坑：local 写 `activeHours.enabled=true` 后 `ac-active-boundary` 不补布，改走 sync 通道「关再开」两次写入后正常补布并指向 23:00。
- **采样双面**：① Chrome MCP 检查点（本机唯一可用通道——浏览器在 Windows 侧、WSL 内无裸 CDP 端口），智能体在阶段边界经 `evaluate_script`（serviceWorkerId 指向扩展 SW，注意 reload 后换新 sw-N）跑 probe 并存盘 `record`；② `stability-watch.mjs watch` 无人值守档仅当浏览器带 `--remote-debugging-port=<port>` 启动时才可用（本机当前不行，别空转污染证据完整率）。
- **账本与判据**：与 stability-watch 共用 `.test-tmp/stability/` JSONL 账本；`report` 在规则引擎发布判据之上叠加跨阶段核对（时段外驱动闹钟泄漏 / 驱动不符 / 版本漂移 = error，缺期望闹钟 = warn）与覆盖矩阵（阶段、驱动、相位翻转次数、诊断事件源）。
- 首发实录（2026-09-20 09:34，0.9.52 live）：智能模式相位翻转正常、页定时器写入与智能 off 段吻合、`ac-active-boundary` 指向当晚 23:00；**当晚 23:00 边界关机与次日 08:00 重开为首个真实验证点**，Day2 循环模式切换与深夜压力注入次之。

## 用户手动验证清单

每次代码改动后,用户在 Edge 中:

1. `edge://extensions/` → 找到 AC-UST → 点"重新加载"按钮
2. 打开 popup → 看标题行中的版本号与构建时间,确认当前加载的是最新构建
3. 点「召唤医生」按钮 → 检查所有 ✅/❌
4. 如果有红灯,先看头栏构建时间是否最新;最新则报 bug,不是最新则重新 reload 扩展
5. 在其他应用工作或将浏览器最小化，观察下一次自动任务：不弹出浏览器、不切标签；返回后核对冷气状态与页面关机时间，不能只看焦点未变就认为操作成功。
