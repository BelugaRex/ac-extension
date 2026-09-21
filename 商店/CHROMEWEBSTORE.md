# AC-UST — Chrome Web Store Listing Metadata

> 用于 Chrome Web Store 开发者信息中心。上架入口：https://chrome.google.com/webstore/devconsole

## 基本信息

| 字段 | 值 |
| --- | --- |
| 名称 | AC-UST |
| 版本 | 0.9.58 |
| 清单 | Manifest V3 |
| 类别 | 工作效率（Productivity） |
| 语言 | 中文（简体）、English |
| 交易者状态 | 由作者按开发者帐号的实际法律身份填写；仓库不预设 |

## 简短说明

### 中文

为 HKUST Smart Power Meter 提供 PWM 冷气定时、智能天气控制、可选限时运行和跨设备相位对齐。

### English

PWM AC scheduling, weather-based smart control, optional operating-hour limits, and cross-device phase alignment for HKUST Smart Power Meter.

## 0.9.58 更新说明

### 中文

修正一处健康检查报告的级别分类（不影响控制逻辑与界面行为）：当操作目标页面刚好在指令发出的瞬间被系统自行回收时，此前会被记为“错误”并触发红色告警，实际上这是页面生命周期的正常竞态、且扩展会在下一轮自动重新打开页面并完成操作（实测 2 分钟内完成）。现在这类情况改记为“警告”并单独标识，便于区分“竞态”与“真正失败”。

### English

Corrected the severity of one self-check signal (no control-logic or UI change): when the target page happens to be reclaimed by the browser at the very moment an instruction is sent, it was previously logged as an error and raised a red alert — even though this is a normal page-lifecycle race and the extension automatically reopens the page and completes the action on the next cycle (observed within 2 minutes). Such cases are now logged as a warning with their own label, so a race is distinguishable from a genuine failure.

## Previous release notes

### 中文

修复循环模式开机写入偶发失败的根本原因（由 48 小时连续运行实测定位）。实测发现电源页面的时间选择器在面板关闭后，并不会把面板标记为“已隐藏”，而是永久停留在“正在离开”的过渡状态；扩展此前只把“已隐藏”视为关闭，于是已请求关闭的面板一直被当作仍然打开——写入虽然已经成功落页，却被判定为失败、开机被推迟到下一时段（现场单次停机最长 52 分钟）。现在“正在离开”的过渡状态也算作已关闭，正在进入的面板仍按打开处理；同时补齐失败诊断的字段传递（上一版新增的判据此前未送达报告）。

### English

Root-cause fix for the intermittent failure when arming the power-off timer in interval mode (pinned down by a 48-hour continuous run). Field testing showed that once the picker panel closes, the page component never marks it as “hidden” — it stays permanently in a “leaving” transition state. The extension only treated “hidden” as closed, so a panel that had already been asked to close kept counting as open: a write that had already landed was judged a failure and the power-on was deferred to the next slot (up to 52 minutes of downtime in the field). The “leaving” transition state now also counts as closed, while an entering panel still counts as open. Failure diagnostics are also fully wired through (the extra signals added in the previous version were not reaching the report).

## Previous release notes

### 中文

改进偶发写入失败的诊断信息（不影响控制逻辑与界面行为）：当写入关机时间后确认面板迟迟未关闭时，医生检查报告现在会记录更多现场特征——可见面板的数量、其中是否有上一次遗留的面板、以及输入框的展开状态，便于进一步定位这个偶发问题。

### English

Better diagnostics for an occasional write failure (no control-logic or UI change): when the picker panel lingers after writing the power-off time, the self-check report now records more context — how many panels are visible, whether any of them is a leftover from a previous interaction, and the input's expanded state — to help pin down this intermittent issue.

## Previous release notes

### 中文

继续修复循环模式开机写入的可靠性（48 小时连续运行实测驱动）：上一版让扩展在确认面板迟迟未关时主动收起面板，但实测发现当页面上残留着上一次交互留下的下拉面板时，主动关闭只作用于当前控件、收不掉残留面板，写入仍会被误判为失败并推迟到下一时段。现在会同时请求关闭当前控件与每一个仍可见的面板，残留面板也能被收掉；若面板确实关不掉，行为与判断标准不变（不会把未关闭的面板当作成功）。另外，失败时诊断记录会带上可见面板的特征串，便于后续定位。控制逻辑与界面行为不变。

### English

Further reliability fixes for interval-mode power-off writes, driven by a 48-hour continuous run: the previous version actively dismissed the picker panel when it lingered, but field runs showed that when a leftover panel from a previous interaction is still on the page, the dismissal only affected the current control and could not close the leftover one — the write was still misread as a failure and deferred to the next slot. The extension now requests dismissal for the current control and every visible panel, so leftovers are cleared as well; if a panel genuinely cannot be closed, the behavior and the acceptance rule are unchanged (an unclosed panel is never treated as success). Failure diagnostics now also carry a fingerprint of the visible panels for faster field diagnosis. Control logic and UI behavior are unchanged.

## Previous release notes

### 中文

循环模式可靠性修复（48 小时连续运行实测驱动）：① 开机写入关机定时器后，若确认面板偶发没有及时关闭，现在会主动收起面板再复核——已写成功的时刻不再被误判为失败，避免白白推迟到下一个时段（现场单次冷气停机最长因此缩短约 50 分钟）；② 循环模式运行期间现在会正确记录页面定时器状态，停机边界不再多走一次「补设 1 分钟保险」的往返，医生检查报告里「页面定时器」一行也不再显示为空，跨设备的状态比对重新有本地真相可依。控制逻辑与界面行为不变。

### English

Reliability fixes for interval (PWM) mode, driven by a 48-hour continuous run: (1) after writing the power-off time, if the picker panel occasionally fails to close in time, the panel is now actively dismissed before re-verifying — a successfully written time is no longer misread as a failure, so the AC is no longer needlessly deferred to the next slot (field runs saw up to ~50 minutes of unnecessary downtime); (2) the page timer state is now correctly recorded while interval mode is running, so the shutdown boundary no longer takes an extra "re-arm a 1-minute fuse" round trip, the self-check report no longer shows the page timer as empty, and cross-device state comparison once again has a local source of truth. Control logic and UI behavior are unchanged.

## Previous release notes

### 中文

医生检查报告（病历）逐功能补全「设置情况」：循环定时的开/关分钟数与智能灵敏度档位现在无论当前处于哪种模式都会在检查段显示；限时运行除时段值外，新增时段合法性提示（开始必须早于结束——非法时段会明确说明自动控制已安全暂停，不会与时段外的正常暂停混淆）以及当前时刻是否在时段内。判定口径与后台一致，非法配置不会被误报为正常。可靠性修复：智能模式的开机半点若被静默跳过（如电脑唤醒后服务工作者补投递迟到），看门狗会在 5 分钟内把开机补上，不再等到下一个半点；热天不再因此丢失整段制冷窗口。

### English

The doctor's report (self-check) now covers every feature's configuration: interval timer on/off minutes and smart sensitivity are always shown regardless of the active mode; operating-hour limits now report window validity (start must precede end — an invalid window is explicitly reported as a safe pause, not confused with a normal out-of-hours pause) and whether the current time falls inside the window. Judgments share the same rules as the background, so a locked-out configuration is no longer misread as healthy. Reliability fix: when a smart-mode power-on boundary is silently skipped (e.g., after the computer wakes up), the watchdog now restores the missed power-on within 5 minutes instead of waiting for the next half-hour boundary.

## Previous release notes

### 中文

读取空调控制页的「Power-off after」更稳：长开的控制标签页只会拿过期快照做判断——定时器数值只在页面加载时刷新一次，旧版本可能据此采纳过期的关机时刻、甚至把过去的切换时间写入计划导致定时不再触发。现在会识别这类过期读回并放弃采纳，只读控制页统一选取最新打开的精确控制页；诊断报告新增对应取证事件，便于现场归因。控制逻辑与界面行为不变。

### English

Reading the "Power-off after" control is now stale-proof: a long-lived AC control tab only refreshes the timer value once at page load, and older builds could adopt that outdated snapshot — even writing a past switching time into the schedule, which then blocked the timer from firing. Such stale reads are now detected and discarded, read-only page selection consistently uses the most recently opened exact control page, and a dedicated diagnostic event makes field attribution possible. Control behavior and UI are unchanged.

## Previous release notes

### 中文

隐藏后台页「用完即关」：定时器写入页与开机布防控制页在流程终态立即关闭，不再多挂一分钟等待回收闹钟到点——修复「开了额外的空调页面但不主动关掉」的现场观感。1 分钟回收闹钟登记仍保留，作为后台服务中途被系统挂起时的兕底保险；预布防移交期间不提前回收的既有契约不变。

### English

Hidden background pages now close immediately when their workflow reaches its end state: the timer write page and the arming control page no longer linger for an extra minute waiting for the cleanup alarm — fixing the reported "extra AC tab that never closes" behavior. The one-minute cleanup alarm registration is kept as a fallback in case the background service is suspended mid-flow; the existing contract that deferred handover pages are not closed early is unchanged.

## Previous release notes

### 中文

诊断报告可读性改进：「页面定时器 vs 应设时间」一行现在按三种情况分别说明——一致时直接显示；当前状态算不出应设值时说明「已设即正常」；不一致时明确告知这是关机保险丝通道的瞬时时差、后台约 5 分钟内自愈并在下一周期自动校正，不代表控制失效。此前这三种情况共用一行文案，容易把瞬时时差误读为扩展故障。

### English

Diagnostics readability: the "page timer vs expected" row now distinguishes three cases — matching values, states where the expected value cannot be computed (an already-set timer is treated as normal), and mismatches, which are explicitly described as transient fuse-channel lag that self-heals within about 5 minutes and corrects at the next cycle rather than a loss of control. Previously all three cases shared one row, making a transient lag look like an extension failure.

## Previous release notes

### 中文

连转触发线上调：智能控制的「需求折算」触发线从超过 26 分钟改为超过 27 分钟——炎热边缘工况不再轻易进入压缩机不停机的整周期连转，而是维持每半小时 25/5 的占空比封顶；满档连转门槛从体感约 33.8°C 上移到约 34.2°C（折合室内约 28.3°C）。

### English

The run-through trigger line moves up: smart mode now requires demand above 27 minutes (previously 26) before keeping the compressor running non-stop, so borderline hot conditions stay on the 25/5 duty-cycle cap instead; the full-cycle threshold rises from ≈33.8°C to ≈34.2°C apparent (≈28.3°C indoor).

## Previous release notes

### 中文

文案消歧：倒计时改为「N 分钟后自动开启/关闭，循环继续」，明示这是占空比循环的间歇而非一次性关机计划；弹窗诊断在页面定时器控件为空时明确说明定时器由扩展经后台页面布防并验证、已打开的标签页刷新后才显示该值。另外，舒适零点经作者实测从体感 23°C 回调到 25°C（同一温度下建议开启时长整体回落，整周期连转门槛回升到体感约 33.8°C）。

### English

Copy clarifications: the countdown now reads "N min until auto on/off, cycle continues", making clear it is a duty-cycle interval rather than a one-shot shutdown plan; the popup diagnostic explains, when the page timer control is empty, that the timer is armed and verified via a background page and an already-open tab only shows it after a full reload. Additionally, the comfort zero point moves back from 23°C to 25°C apparent temperature after real-world testing (recommended on-minutes decrease at the same temperatures; the run-through threshold rises to ≈33.8°C apparent).

## Previous release notes

### 中文

智能建议时长整体上调：舒适零点从体感 25°C 回到 23°C（增益不变），同一温度下建议开启分钟数整体增加，整周期连转门槛回落到体感约 31.8°C（折合室内约 26°C）；连转触发线维持「需求超过 26 分钟」。

### English

Smart recommendation durations increase overall: the comfort zero point moves back from 25°C to 23°C apparent temperature (gain unchanged), so the recommended on-minutes grow at the same temperatures, and the full-cycle run-through threshold comes back down to ≈31.8°C apparent (≈26°C indoor); the run-through trigger line stays at "demand above 26 minutes".

## Previous release notes

### 中文

室内温度估计不再叠加「太阳得热」修正——拉上窗帘后，阳光直射对室温的影响可以忽略。白天炎热时段的建议开启时长更贴近实际体感，正午不再系统性偏多。

### English

The indoor-temperature estimate no longer adds a solar-gain correction — with curtains drawn, direct sunlight has little effect on room temperature. Suggested run times during hot daytime hours now track the actual feel more closely, without the midday bias.

## Previous release notes

### 中文

智能建议时长整体下调：舒适零点从体感 23°C 回到 25°C（增益不变），同一温度下建议开启分钟数整体减少，整周期连转门槛上移到体感约 33.8°C（折合室内约 28°C）；连转触发线维持「需求超过 26 分钟」。

另修复上一版引入的一处内部回归：智能控制的「连转」（炎热时段压缩机不停机、每 30 分钟滚动评估）延续时，下一轮自动开关会因一次内部报错而未被安排，要靠每 5 分钟的自检兑底才能恢复（现场表现为诊断里连续两条 ❌ 后自愈）。现在报错已修复，连转延续一次到位，下一轮自动开关照常提前布好。

### English

Smart recommendation durations are reduced overall: the comfort zero point moves back from 23°C to 25°C apparent temperature (gain unchanged), so the recommended on-minutes shrink at the same temperatures, and the full-cycle run-through threshold rises to ≈33.8°C apparent (≈28°C indoor); the run-through trigger line stays at "demand above 26 minutes".

Also fixes an internal regression introduced in the previous release: when a smart-control run-through continues (the compressor keeps running through hot periods on rolling 30-minute evaluations), the next automatic switch was left unscheduled due to an internal error, relying on the 5-minute watchdog to recover (in the field this showed as two consecutive ❌ entries followed by self-healing). The error is fixed and run-through continuation now completes in one pass, with the next switch armed ahead of time as usual.

## Previous release notes

### 中文

修复一处内部取证日志的崩溃：当「迟到的开机补开」被调度规划器拒绝时——这也正是那条日志唯一存在的意义——日志本身会先报错，使整轮智能步骤以失败结束，且在下一次扩展重新加载前不再安排自动开关。现在该日志只使用当轮已知的计划值，拒绝原因会被正常记录，后续调度不再中断。

### English

Fixes a crash in an internal forensics log: when a late-boundary power-on re-open was refused by the planner — the only case that log exists to record — the log itself threw before it could be written, ending the whole smart step in failure and leaving the next automatic switch unscheduled until the extension was reloaded. The log now uses only values already known for the current cycle, so the refusal reason is recorded and subsequent scheduling continues.

## Previous release notes

### 中文

三项打磨：一、若开机指令实际已生效但确认链路被坏页面打断，扩展此前会等到下个半点才恢复关机保险，现在看门狗会在 5 分钟内发现「空调在运行而保险丝缺失」并按计划补写，缩短无保护窗口；二、修复一条诊断日志的自相矛盾文案（把下一轮决策的时长套在当前周期上）；三、头栏倒计时在保险丝仍在未来时直接指向保险丝时刻，不再被半点前的内部评估闹钟误导成「N 分钟后自动关闭」。

### English

Three polish items: when a power-on command actually took effect but its confirmation chain was interrupted by a broken page, the extension used to wait until the next half-hour to restore the power-off fuse — a watchdog now detects "AC running without a fuse" within 5 minutes and re-arms it as planned; a self-contradictory diagnostic log line (printing the next cycle's durations over the current one) is fixed; and the header countdown now points at the power-off fuse while it is in the future, instead of being misled by the internal pre-boundary evaluation alarm.

## Previous release notes

### 中文

修复一类被误报的开机失败：当冷气标签页被浏览器冻结（back/forward cache）或学校服务器响应缓慢时，开机指令往往已经生效，但扩展拿不到「Execution succeeded」成功回执，整轮开机被误报成「未确认」并推迟到下一个半点。现在确认链报败时会直接读回实际开关状态（最长 45 秒窗口）：已开机即按实际状态判成功并照常布防关机保险，只有确实未开机才走原推迟流程；诊断记一条 ⚠️ 供观察，不再产生虚假故障。

### English

Fixes a class of falsely reported power-on failures: when the AC tab is frozen by the browser (back/forward cache) or the school server responds slowly, the power-on command has usually already taken effect, but the extension never receives the "Execution succeeded" toast and the whole round is misreported as "unconfirmed" and postponed to the next half-hour. When the confirmation chain reports failure, the extension now reads back the actual switch state (up to a 45-second window): if the AC is on, the round succeeds based on the actual state and the power-off fuse is armed as usual; only a genuinely unreached state falls through to the original defer path, with a ⚠️ diagnostic entry for observability instead of a false failure.

## Previous release notes

### 中文

修复电脑重启后可能出现的一次性错过开机：重启后若某个半点边界的预评估缺席，下一次闹钟到来时（该闹钟本身落在半点上、且当前周期的关机截止仍在未来），扩展此前会把这次开机静默顺延到再下一个半点——炎热时段可能整段 30 分钟没有制冷，且诊断里不留任何痕迹。现在这种情况会按设计立即补开当前周期（补开锚点保持关机时间对齐半点网格，并遵守压缩机最短停机间隔）；若因安全余量不足无法补开，诊断会记一条 ⚠️ 说明原因，不再静默。

### English

Fixes a one-time missed power-on that could follow a computer reboot: if a pre-boundary evaluation was skipped after the restart, the next alarm (which lands exactly on a half-hour boundary, with the current cycle's power-off deadline still in the future) used to silently postpone the power-on to yet another half-hour — potentially leaving a hot period without cooling for a full 30 minutes, with no trace in the diagnostics. The current cycle is now opened immediately as designed (the re-open anchor keeps the page power-off timer aligned to the half-hour grid and honors the compressor minimum off-time); when it genuinely cannot be opened safely, a ⚠️ diagnostic entry explains why instead of failing silently.

### 中文

开机确认改为「状态优先、弹窗辅助」：点击开关后若「Execution succeeded」成功提示 15 秒内未出现（慢服务器/慢渲染下偶发），扩展不再把整轮开机报成故障——它会先等状态稳定再读实际开关状态，已达标即判成功（在诊断里记一条 ⚠️ 供观察）；只有实际状态未达标才走刷新恢复与重试。此前这类瞬态会被记成 ❌ 并触发一次额外的页面刷新。

### English

Power-on confirmation now treats the actual switch state as the source of truth, with the success toast as an auxiliary signal: if the "Execution succeeded" toast does not appear within 15 seconds (occasionally on slow servers), the extension no longer flags the whole power-on as failed — it waits for the UI to settle, reads back the actual switch state, and succeeds if the target state is already reached (logging a ⚠️ diagnostic entry for observability); only a genuinely unreached state falls through to the refresh-recovery and retry path.

### 中文

修复先行版本现场报过的一个可靠性缺陷：当计划出的下一次触发时刻已过期（页面写入流程较慢时可能出现），扩展此前会清掉闹钟后再尝试重建、重建失败即留下「零闹钟」状态，智能自动化静默停摆，已开机的空调失去关机保险丝。现在陈旧计划会被自动钳制为 1 分钟后重估（伴随一条 ⚠️ 诊断记录），自动化永不因单个坏计划而失联；修理与重试路径同时改用新鲜时钟计算重试时刻。

### English

Fixed a reliability defect seen in the field on the early-access build: when a scheduled next-trigger time turned out to be in the past (possible when page writes are slow), the extension used to clear the alarm first and then fail to recreate it, leaving zero alarms — smart automation went silent and a running AC lost its power-off fuse. A stale plan is now clamped to "retry in 1 minute" (with a ⚠️ diagnostic entry) so automation never goes dark over a single bad plan; repair and retry paths also compute retry times with a fresh clock.

### 中文

舒适零点从体感 25°C 回调到 23°C（增益保持 2 分钟/°C）：同一温度下智能模式开启时长整体增加（体感 30.3°C 满档 16→20 分钟，31.6°C 满档恢复 25/5 封顶），整周期连转门槛回落到体感约 31.8°C（折合室内约 26°C）；连转触发线维持「需求超过 26 分钟」。

### English

The comfort zero point moves back from 25°C to 23°C apparent (gain stays at 2 minutes per °C): smart mode schedules more minutes at the same room temperature (full slider gives 20 instead of 16 minutes at 30.3°C apparent, and 25/5 again at 31.6°C), while the full-period run threshold comes back down to about 31.8°C apparent (around 26°C indoor); the trigger stays at "demand above 26 minutes".

### 中文

连转延续确认成功后，会自动刷新一次固定的冷气页面，让页面上显示的关机时间与服务器端保持同步（此前页面显示会停留在上一轮写入值，需手动刷新才能追上）。刷新为显示层复核动作，失败静默、不影响已确认的控制状态。

### English

After a run-through continuation is confirmed, the pinned AC page now refreshes itself once to sync the displayed power-off time with the server side (previously the display would stay on the previous cycle's value until manually refreshed). The refresh is a display-layer review: it fails silently and does not affect the confirmed control state.

### 中文

舒适零点回调到体感 25°C（增益保持 2 分钟/°C）：同温下智能模式开启时长整体减少，整周期连转门槛上移到体感约 33.8°C（折合室内约 28°C）；连转触发线维持「需求超过 26 分钟」。

### English

The comfort zero point moves back to 25°C apparent (gain stays at 2 minutes per °C): smart mode schedules fewer minutes at the same room temperature, the full-period run threshold rises to about 33.8°C apparent (around 28°C indoor), and the trigger stays at "demand above 26 minutes".

### 中文

诊断显示优化：连续运行的关机时间延长评估期间（写 + 验证，可长适数分钟），诊断不再把「闹钟已被触发、新时钟尚未提交」的正常瞬态误报为故障，改为提示「评估进行中」；超过 3 分钟仍缺失则照常报错。

### English

Diagnostic polish: during the run-through fuse extension evaluation (write + verification, which can take minutes), the diagnostics no longer flag the normal transient where the alarm has fired but the next clock is not yet committed as a failure — it now reports "evaluation in progress"; a still-missing clock after 3 minutes is still reported as an error.

### 中文

修复热时段连续运行偶发多停机一次：延长关机时间的新鲜页验证与补写此前只等页面就绪 30 秒，学校服务器慢响应窗口内不够用，导致延长尝试反复失败、空调多停机 5 分钟。现在等待时间与页面刷新恢复路径对齐（45 秒），延长尝试在慢窗口内更可能一次成功。

### English

Fixed an extra stop during hot-period continuous running: the fresh-page verification and supplemental write of the run-through fuse extension only waited 30 seconds for page readiness, which was not enough during slow-server windows, so extension attempts kept failing and the AC stopped for 5 minutes unnecessarily. The waits now align with the page-refresh recovery path (45 seconds), making extension attempts far more likely to succeed in one pass.

### 中文

修复连转延展的一次误判：诊断曾打印出自相矛盾的「实装非连转 on=30/off=0」（30/0 恰是连转），根因是时长字段被旧数据写成字符串后未做数值归一，导致整周期连转被误判并多停机 5 分钟。现判定与日志均对类型健壮，字符串会以 `on="30"` 形式原样出现在诊断里。同时，页面导航导致的「消息通道关闭」类回执丢失（切换本身多已成功）在诊断中降级为提示，不再显示为故障。

### English

Fixed a misclassification in run-through extension: diagnostics printed the self-contradictory "实装非连转 on=30/off=0" (30/0 IS the run-through pair) because a duration field persisted as a legacy string skipped numeric normalization, costing an extra 5-minute stop. Classification and logs are now type-robust, and strings surface verbatim as `on="30"`. Also, receipt-loss errors caused by page navigation ("message channel closed" — the toggle itself usually lands) are now downgraded to warnings instead of failures.

### 中文

「复制病历」现在包含完整弹窗快照：版本与构建、AC 状态与倒计时、自动控制与模式面板、限时运行、余额预计与警示条（取自复制瞬间的所见状态），随后仍是完整的医生检查结果；一次粘贴即可同时提供「所见」与「检查」两份证据。

### English

"Copy medical record" now includes a full popup snapshot — version and build, AC state and countdown, automation and mode panels, operating-hours limit, balance estimate, and banner (captured at copy time) — followed by the complete doctor's checkup results, so a single paste provides both what the user saw and what the doctor found.

### 中文

后台现在最多保留一个空调页面：固定的（pinned）空调标签页优先保留，否则保留最新打开的一个，多余的自动关闭——自动控制不再在后台留下一堆没人看的空调页面。连续运行偶发的「关机再开机」事件现在会在诊断里记录具体原因，便于排查。

### English

At most one AC tab is kept in the background: a pinned AC tab is kept first, otherwise the newest one, and extra tabs are closed automatically — background automation no longer leaves a pile of AC pages behind your back. Occasional off-then-on cycling during continuous running now records the concrete cause in diagnostics for easier troubleshooting.

### 中文

修复 PWM 自动开启前写页面关机时间失败时诊断信息不足：诊断面板现在会显示具体失败阶段与页面实际值（此前只显示「输入框未接受时间」，无法定位真实原因）；失败历史同时进入后台诊断日志，便于排查跨午夜时段的写入失败。

### English

When the page power-off timer write fails before the PWM automatic turn-on, the diagnostic panel now shows the concrete failure stage and the page's actual value (previously it only reported "input rejected the time", with no clue why); failures are also recorded in the background diagnostic log to aid investigating writes around midnight.

### 中文

修复角标与弹窗倒计时不同步：每分钟刷新角标的定时器与 5 分钟自愈定时器若被浏览器回收，此前只有手动打开诊断才会补建，于是角标可能静默停在旧数字。现在两者互相补建，只要任一个还在工作，另一个会在 1~5 分钟内自动恢复。

### English

Run-through now writes the shutdown time 5 minutes past the next decision point (a run-through decided at 00:00 sets the shutdown time to 00:35), so the next half-hour evaluation still has 7 minutes of headroom to overwrite it — no more stops on the hour caused by the shutdown time expiring at the instant the decision is re-evaluated. The cycle length stays 30 minutes; the extra 5 minutes belongs only to the shutdown fuse.

### 中文

修复热夜智能控制反复「关机又开机」：决定「是否延长关机时间」的门槛此前用的是最坏情况下的写入超时（80 秒），而评估只提前 120 秒，于是后台在后台唤醒晚于 40 秒就放弃延长 —— 关机时间照常在整点生效（空调停），5 分钟后才重新开启，最热的几小时里每小时来回两次，对压缩机很伤。现在只要还剩 15 秒就尝试写入：写入被打断的结果与放弃相同，但成功就整夜不中断。这类情况也会在诊断里留下记录，不再出现「诊断全绿而空调在停机」。

### English

Fixed repeated off-then-on cycling during hot-night smart control. The check that decides whether to extend the shutdown fuse used the worst-case write timeout (80 s) while the re-evaluation only runs 120 s ahead, so a worker waking up more than 40 s late would give up extending: the shutdown time still took effect on the hour (AC stops) and the AC was reopened 5 minutes later — up to twice an hour during the hottest hours, which is hard on the compressor. Extension is now attempted whenever 15 s or more remain; an interrupted write behaves exactly like giving up, but a successful one keeps the AC running all night. These events now also leave a diagnostic record instead of showing "all green" while the AC is cycling.

### 中文

修正「预估温度」标签：读数用的是体感温度（含湿度/风修正），标签此前仍写着「室内温度」，会让人按室内温度复核时对不上（例如 26.6 °C 对应 11 分钟，而按室内 24.0 °C 算只有 3 分钟）。现在标签与公式同源。

### English

The estimated-temperature label now matches the value: the readout uses the apparent temperature (with humidity/wind correction) while the label still said "indoor", which made the numbers look inconsistent when checked by hand (26.6 °C → 11 min, but 24.0 °C indoor would give only 3 min).

### 中文

「数据更新」时间按用户口径改回显示**我们触发更新的时刻**，并去掉「延迟」标注：显示气象数据自身的观测时刻容易让人误解数据过旧。

### English

The "data updated" time now shows the moment we triggered the refresh, and the lag annotation is removed: showing the weather data's own observation time made the data look stale and was confusing.

### 中文

状态显示两处修正：空调实际停止前两分钟，角标不再提前变成灰色（现在会保持绿色并倒计时到停机时刻，弹窗主倒计时同步显示「将在 HH:MM 自动关闭」）；「数据更新」改为显示气象数据的**观测时刻**并标注延迟，不再把「我们上次拉取的时刻」当成数据时刻。

### English

Two status-display fixes: the toolbar badge no longer turns grey two minutes before the AC actually stops (it stays green and counts down to the shutdown moment, and the popup countdown now reads "auto off at HH:MM"); and the "data updated" line now shows the **observation time** of the weather data with its lag, instead of the time we last fetched it.

### 中文

状态显示两处修正：空调实际停止前两分钟，角标不再提前变成灰色（现在会保持绿色并倒计时到停机时刻，弹窗主倒计时同步显示「将在 HH:MM 自动关闭」）；「数据更新」改为显示气象数据的**观测时刻**并标注延迟，不再把「我们上次拉取的时刻」当成数据时刻。

### English

Two status-display fixes: the toolbar badge no longer turns grey two minutes before the AC actually stops (it stays green and counts down to the shutdown moment, and the popup countdown now reads "auto off at HH:MM"); and the "data updated" line now shows the **observation time** of the weather data with its lag, instead of the time we last fetched it.

### 中文

天气预取时间改为离控制边界固定 5 分钟（`:25`/`:55`）：天文台将军澳数据按 10 分钟一档发布且约有 10 分钟延迟，提前 5 分钟取才能稳定拿到最新一档，让每轮开启时长更贴合当时的真实天气。同时开始记录数据的观测时刻，便于核对新鲜度。

### English

Weather prefetch now runs a fixed five minutes before each control boundary (`:25`/`:55`). The Observatory's Tseung Kwan O data is published in 10-minute steps with about a 10-minute delay, so a five-minute lead reliably picks up the newest step and keeps each run duration closer to the actual conditions. The observation timestamp of the source data is now recorded as well, so freshness can be verified.

### 中文

天气预取时间改为离控制边界固定 5 分钟（`:25`/`:55`）：天文台将军澳数据按 10 分钟一档发布且约有 10 分钟延迟，提前 5 分钟取才能稳定拿到最新一档，让每轮开启时长更贴合当时的真实天气。同时开始记录数据的观测时刻，便于核对新鲜度。

### English

Weather prefetch now runs a fixed five minutes before each control boundary (`:25`/`:55`). The Observatory's Tseung Kwan O data is published in 10-minute steps with about a 10-minute delay, so a five-minute lead reliably picks up the newest step and keeps each run duration closer to the actual conditions. The observation timestamp of the source data is now recorded as well, so freshness can be verified.

### 中文

修复「已布防的关机时长」与后台记录的时长可能不同源的问题（现场表现为建议值与实际停机时刻对不上、停机时间被拉长）。现在每轮布防后都会把本轮实际使用的时长写回记录，读数、诊断与实际停机保持一致。

### English

Fixed a case where the armed shutdown duration could differ from the duration recorded in the background state (seen as the suggestion not matching the actual shutdown moment, with longer off periods). Every cycle now writes the duration it actually armed back into the state, so the readout, the diagnostics and the real shutdown stay in sync.

### 中文

修复热夜连续运行偶发中断：上一轮分段运行、下一轮需要连续运行时，旧版可能把恢复时间顺延整整一个周期（表现为「建议 30/30 却停机 30 分钟」）。现在会在安全定时器动作后按压缩机最短停机时间尽快恢复，并在每个周期都提前一个完整写入预算重估下一轮决策。

### English

Fixed an occasional break in continuous hot-night running: when the previous cycle ran intermittently and the next one needed to run continuously, the old build could postpone the restart by a full cycle (seen as "suggested 30/30 while the AC stayed off for 30 minutes"). It now resumes with the minimum compressor rest after the safety timer fires, and every cycle re-evaluates the next decision a full write budget ahead.

### 中文

灵敏度滑块覆盖面加宽：同一温度下整体更冷（默认档位在 30°C 室外夜会进入整周期连转，热夜中档由 16/14 提到 20/10）；干湿夜差异仍按体感温度决定。页面定时器写入改为事件驱动并在固定预算内回话，网络/页面较慢时不再出现「写入超时」。

### English

The sensitivity slider now covers a wider range and cools more at the same temperature: the default level runs the full cycle on a 30°C outdoor night, and hot-night mid-slider output rises from 16/14 to 20/10. Humid versus dry nights are still distinguished by the apparent temperature. Page-timer writes are now event-driven and always answer within a fixed budget, so slow pages no longer produce write timeouts.

### 中文

弹窗「预估温度」改为显示体感温度（室温加湿度/风修正），与决定开启时长的温度同源，读数与分钟数可以互相验证。

### English

The popup temperature readout now shows the apparent temperature (indoor estimate plus humidity/wind correction), the same value that drives the run duration, so the readout and the minutes can be cross-checked.

### 中文

修复重载间隙：扩展重载/安装后的首个智能边界不再沿用旧时长——边界处无条件应用新鲜天气决策，重载后连转计划立即落地。

### English

Fixed a reload gap: the first smart boundary after an extension reload now applies the fresh weather decision unconditionally instead of reusing stale durations, so the run-through plan lands immediately after a reload.

### 中文

决策公式采纳用户提案精简为「开 = K × 2 × (体感 − 23)」：斜率 2、体感零点 23；热夜直开线移除（满档自然连转门槛 ≈ 室内 27°C，与原热夜线重合）；湿度经体感仍影响时长。热夜中档出力较上一版温和（干夜约 21/9），满档热夜仍连转。

### English

The decision formula is simplified per user proposal: run minutes = K × 2 × (apparent temp − 23), removing the hot-night override line (the natural full-sensitivity run-through threshold lands at ≈27°C indoor, matching the old line). Humidity still shapes durations through the apparent temperature. Hot-night mid-slider output is milder than the previous release (~21/9 on dry nights); full slider still runs continuously on hot nights.

### 中文

实测热夜开得不够：室内估计温度达到 28°C（天文台热夜标准）时，每 30 分钟周期的开启时长不再低于灵敏度对应下限（K×25 分钟，约 8 档起整周期连转）。滑块语义不变，温和夜间不受影响。

### English

Field feedback showed hot nights were under-cooled: once the indoor estimate reaches 28°C (the Observatory's hot-night line), each 30-minute cycle guarantees a minimum run time proportional to the sensitivity slider (K × 25 minutes; from about level 8 the AC runs the full cycle). Slider semantics are unchanged and mild nights are unaffected.

### 中文

实测满档仍偏热：负载增益由 3 提高到 4.5 分钟/°C，舒适目标由 24°C 降至 23°C。满档下室温约 27.4°C 即触发整周期连转，30°C 的夜间中档约占空比 25/5；中低灵敏度档位同比例加强制冷力度。

### English

Field testing showed full-power cooling was still too warm: the load gain is raised from 3 to 4.5 minutes per °C and the comfort target lowered from 24°C to 23°C. At full sensitivity the full-cycle run-through now triggers near 27.4°C indoor, giving roughly a 25/5 duty cycle on 30°C nights at mid sensitivity; lower sensitivity levels get a proportionally stronger cooling push.

### 中文

智能控制模型升级为「室内温度估计」：以室外气温的慢速加权平均加白日太阳得热推算室内温度，再换算开启时长；建议超过 25 分钟时整周期连转，下一半点自动重估。湿热傍晚不再过早停机，舒适度与连续运转的压缩机保护兼得。

### English

The smart control model now estimates indoor temperature from a slow weighted average of outdoor readings plus daytime solar gain, and converts it into run minutes. When the suggestion exceeds 25 minutes, the AC runs the full cycle and re-evaluates at the next half-hour boundary. The page-refresh readiness window is also extended (30s → 45s) to reduce false failures when the school server responds slowly.

## 详细说明（中文 / zh-CN）

```text
AC-UST 是一款为香港科技大学 Smart Power Meter 系统设计的自动冷气控制扩展。

主要功能：
• PWM 循环定时：分别设置冷气开启与关闭分钟数，自动持续循环
• 智能控制：读取香港天文台公开天气数据，在本机计算每个 30 分钟周期的开启时长，并以 0–10 共 11 档灵敏度调节；每周期最多开启 25 分钟，不额外等待关机后五分钟
• 限时运行：默认关闭即全天运行；开启后只在每天指定时段运行，范围外自动暂停并请求页面定时关机
• 可用时刻预计：仅在页面显示 Charge Mode 时读取冷气余额并计算分钟级预计时刻；其他计费模式不显示估算，避免误导
• 页面定时关机：通过 UST 页面自带的 Power-off after 控件执行关机；截止时间向上对齐到整分钟，页面值、新鲜页证明、扩展闹钟和倒计时使用同一个绝对时间。写入后由独立新鲜页按 10/15/20 秒退避回读，失败自动重试，绝不重复点击 OFF 开关
• 精确页面隔离：状态读取、开机和页面定时器读写只允许发生在 URL 完整等于 /njggt/app/home 的页面；尾斜杠、查询串、哈希、相似路径和其他业务页均被拒绝
• 跨设备相位对齐：同一浏览器生态通过浏览器同步补充对齐，UST 页面定时器负责关机相位校验
• 看门狗与召唤医生：检查后台状态并尝试恢复缺失的闹钟，但不保证所有问题都能自动修复；医生检查报告只附带当前构建以来最新 5 条本机脱敏异常，不上传、不跨设备同步
• 清晰低干扰：提供明确文字、语义状态反馈、减弱动态效果与高对比度适配
• 中英双语：支持中文和英文界面，并接入 Crowdin 社区本地化

请勿同时在 Chrome 与 Edge 两个浏览器生态中运行不同配置的 AC-UST。

支持香港科技大学 w5.ab.ust.hk Smart Power Meter 系统。
开源地址：https://github.com/BelugaRex/ac-ust
```

## Detailed Description (English / en)

```text
AC-UST is an automatic air-conditioning controller for the HKUST Smart Power Meter system.

Features:
• PWM cycle scheduling with independently configurable ON and OFF durations
• Smart control that reads public Hong Kong Observatory weather data and locally calculates ON time for each 30-minute cycle, adjustable across 11 sensitivity levels from 0 to 10; each cycle is capped at 25 minutes ON without an extra five-minute post-shutdown wait
• Optional operating-hour limits: leave off for all-day operation, or turn on to use only a daily time window
• Estimated availability calculated only when the portal displays Charge Mode; estimates remain hidden in other billing modes to avoid misleading results
• Timer-based shutdown through the portal's Power-off after control. The portal value, fresh-page proof, extension alarm, and countdown share one absolute deadline rounded up to a whole minute. Persistence is independently verified after 10/15/20-second backoff windows; failures retry without repeatedly clicking OFF
• Exact page isolation: status reads, startup, and timer access require the full /njggt/app/home URL; trailing slashes, queries, hashes, lookalike paths, and other business pages are rejected
• Cross-device phase alignment using browser sync plus the UST page timer
• Watchdog recovery plus Call the doctor reports that include only the five newest redacted local errors from the current build, without uploading or syncing them; repair attempts may not resolve every problem
• Clear, low-distraction UI with semantic feedback and reduced-motion and high-contrast support
• Chinese and English UI with Crowdin-based community localization

Do not run independently configured copies in both Chrome and Edge at the same time.

Supports HKUST Smart Power Meter at w5.ab.ust.hk.
Open source: https://github.com/BelugaRex/ac-ust
```

## 隐私与数据使用

| 字段 | 值 |
| --- | --- |
| 单一用途说明 | 自动控制 HKUST Smart Power Meter 冷气，提供 PWM 循环、智能天气控制、可选限时运行、余额可用时刻预计、页面定时关机和本机状态检查与修复尝试 |
| 远程代码 | 否；不下载或执行远程 JavaScript、Wasm 或其他代码 |
| 隐私政策 URL | https://github.com/BelugaRex/ac-ust/blob/main/%E5%95%86%E5%BA%97/PRIVACY.md |
| 开发者数据收集 | 不向开发者、分析平台或广告服务收集、出售、共享或传输个人数据 |
| 网站内容处理 | 仅在用户登录的 UST Smart Power Meter 页面本地读取冷气状态、Charge Mode、余额和 Power-off after，并把用户请求或计划中的控制操作提交给该 UST 页面；不保存原始 DOM |
| 本地与会话存储 | 设置、运行状态、最近余额、最近成功天气观测及最多 50 条脱敏异常保存在浏览器 `storage.local`；最近余额也会写入 `storage.session` 作为同一浏览器会话的热缓存。超过 1 小时的天气观测在后台控制路径中会视为过期并触发刷新；刷新失败时可继续作为回退，弹窗也可能在刷新前显示最近缓存。诊断消息会脱敏 URL 与邮箱，不记录原始 DOM、余额或帐号信息 |
| 浏览器同步 | 用户启用同步时，仅通过 Chrome/Edge 自身的 `storage.sync` 同步精简配置和 PWM 相位；不经过 AC-UST 或开发者服务器 |
| 扩展直接网络请求 | 扩展直接发起的 HTTPS 请求仅访问用户主动登录的 `w5.ab.ust.hk` 门户和香港天文台 `data.weather.gov.hk` 公开天气 API；天气请求不附带 UST 帐号、页面内容、设置或诊断日志。可选浏览器同步由 Chrome/Edge 自身服务处理，见上一行 |

## 权限理由

| 权限 | 理由 |
| --- | --- |
| `alarms` | 调度 PWM 周期、运行时段边界、看门狗、天气整点刷新和页面定时器重试 |
| `storage` | 保存本地设置、运行状态、天气/余额缓存与脱敏诊断，并在用户启用时通过浏览器帐号同步精简配置和相位 |
| `tabs` | 查找或按需打开 HKUST 冷气页面以读取状态、开机和设置页面关机定时器；不读取、记录或传输其他标签页信息 |
| `offscreen` | 创建无界面文档并维持 runtime Port/heartbeat，帮助 Manifest V3 Service Worker 被回收后恢复后台调度；不读取网站内容、不加载远程代码，也不创建或传输用户 Blob 数据 |
| `scripting` | HKUST 页面脚本未就绪时兜底注入仓库随扩展打包的隔离世界与主世界脚本 |
| `host_permissions: https://w5.ab.ust.hk/*` | 仅在 HKUST Smart Power Meter 页面读取冷气状态、Charge Mode、余额和页面定时器，并执行用户配置的开机/定时关机操作 |
| `host_permissions: https://data.weather.gov.hk/*` | 只读获取香港天文台公开当前天气，在本机计算智能控制开启时长；请求不携带 UST 或用户数据 |

> **审核风险**：当前 `chrome.offscreen.createDocument()` 使用 `reasons: ['BLOBS']`，实际仅建立保活 Port/heartbeat，并不操作 Blob。若审核要求 reason 与实际操作严格一致，应先调整或移除该保活层再重新构建提交；不得为通过审核虚构 Blob 用途。

## 图片资源

| 资源 | 尺寸 | 路径 |
| --- | --- | --- |
| 商店图标 | 128×128 | `商店/素材/icon-128.png` |
| 屏幕截图 1 | 1280×800 | `商店/素材/screenshot-1.png` |
| 屏幕截图 2 | 1280×800 | `商店/素材/screenshot-2.png` |
| 小宣传图块 | 440×280 | `商店/素材/promo-small.png` |
| 滚动宣传图块 | 1400×560 | `商店/素材/promo-marquee.png` |

## 分发设置

| 字段 | 值 |
| --- | --- |
| 应用内购买 | 否 |
| 公开范围 | 私享（Private，仅受信任的测试人员 / 指定 Google 群组） |
| 地理分布 | 香港 |

> “不公开列出（Unlisted）”允许任何拿到链接的人安装；“私享（Private）”才限制为已配置的测试人员。两者都不会跳过 Chrome Web Store 审核。

### 测试人员配置

1. 在开发者信息中心帐号设置中添加受信任测试人员；人数较多时可添加自己管理的 Google 群组。
2. 在商品“分发”页选择“私享（Private）”，并选择允许安装的测试人员或群组。
3. 审核并发布后，只把商店链接发给已授权帐号。

### 审核测试说明

完整功能需要登录 HKUST Smart Power Meter。测试帐号和密码只填写在开发者信息中心的审核专用字段，绝不写入本仓库。建议提供以下步骤：

1. 登录 `https://w5.ab.ust.hk/njggt/app/home`，保持冷气控制页可访问。
2. 打开扩展弹窗，设置开启/关闭分钟数并启用循环定时；确认扩展读取开关状态、写入 `Power-off after` 并显示同一下一次切换时间。
3. 关闭循环定时并启用智能控制；确认出现建议开启分钟数、等效温度和更新时间。移动灵敏度滑块后确认建议值更新；若当前处于 ON 相位，确认页面关机截止时间随之重设，若处于 OFF 相位，新值会在下一次 ON 相位生效。
4. 点击「召唤医生」；确认 `ac-smart-weather`、PWM/看门狗等状态可见，常见问题会尝试自动修复但不保证一定成功，且报告最多附带当前构建最新 5 条脱敏异常。
5. 说明测试帐号是否连接真实冷气设备，以及审核时允许执行的操作范围。

若无法提供 HKUST 审核帐号，提交前应先向审核团队确认替代验证方式；设为私享不会免除审核。

提交审核前还必须确认隐私政策 URL 已随本版本合并到公开 `main`，可在未登录 GitHub 的窗口中直接打开；本地分支或未 push 的路径不能用于正式提交。

## ZIP 上传

运行 `bash ./build.sh` 后，上传 `releases/ac-ust-v0.9.58.zip`。ZIP 内直接包含 `manifest.json`，没有额外的 `dist/` 外层目录。

## 发布流程

1. 运行构建与自动化测试，确认版本、ZIP、图标和本目录资料通过验证。
2. 上传 `releases/ac-ust-v0.9.58.zip`。
3. 填写商品详情、隐私声明、权限理由与审核测试说明。
4. 选择私享（Private）、受信任测试人员和香港地区。
5. 提交审核时选择推迟发布；审核通过后在允许期限内由作者手动发布。

## 支持

- GitHub：https://github.com/BelugaRex/ac-ust
- Issues：https://github.com/BelugaRex/ac-ust/issues