# Bug 报告：step-5-preview 流式输出损坏的并行 tool call，导致该会话被 chat/completions 永久 400（input_invalid）

> 🔒 **已脱敏**：本机用户名、家目录、工作区路径与项目名统一替换为 `<user>` / `<workspace>`；第三方上游名称、对话正文等与本故障无关的私有内容已略去。
> **与故障判定相关的证据——函数名、`arguments` 原值、消息索引、各类计数、时间戳、错误文本——均一字未改。**

**一句话摘要**：`step-5-preview` 在一次流式响应中输出了损坏的并行 tool call（函数名截断为 `replace_string_inFile`、`arguments` 只有一个未闭合的 `{`、正文泄漏 `<function=…>` 原始标记）；这份损坏输出被客户端记入会话历史后，`/v1/chat/completions` 对后续**每一次**重放请求都返回 `400 {"type":"input_invalid"}`，且错误信息不含任何定位线索——**即模型自家产出、API 自家拒绝，同一会话就此永久失效**。同样的历史在其他 OpenAI 兼容上游均可正常处理。

---

## 1. 现场环境

| 项 | 值 |
|---|---|
| 模型 / 端点 | `step-5-preview` · `https://api.stepfun.com/v1/chat/completions`（openai 兼容，stream=true） |
| 客户端 | VS Code Copilot Chat + smallmain.vscode-unify-chat-provider 8.10.0（OpenAI SDK 透传） |
| 请求规模 | **317** 条 messages（req-25–28）／**318** 条（req-29–32，末尾多一条用户消息）、96 个 tools、紧凑 JSON 约 **998 KB**（≈0.95 MiB；日志中格式化后约 1.05 MiB，tools 占 117 KB、messages 占 880 KB） |
| 日期 | 失败窗口 2026-09-20 02:27:18 – 02:30:14 (UTC+8)；02:31:58 起换上游恢复 |
| 用户报错的 Client Request Id | `8439d0c3-be3f-456c-859e-f0363b06f880`（VS Code 客户端侧生成，扩展日志中不出现，无法与贵方服务端记录直接映射；建议按下方时间窗 + model 名检索） |
| 同会话对照上游 | 失败后切到另一家 OpenAI 兼容上游（provider 名称略，`openai-responses` 通道），**同一份历史立即恢复正常** |

## 2. 时间线

| 请求 | 时间 | 结局 |
|---|---|---|
| req-1 ~ req-24 | 02:17:00 – 02:27:03 | ✅ 24 次全部成功（同样的 96 个工具定义、同样的 history 结构） |
| **req-24 的响应流** | 02:26:41 – 02:27:03 | 💣 输出 assistant 消息含 2 个并行 tool call，第 2 个损坏（见 §3） |
| req-25 ~ req-28 | 02:27:18 – 02:28:50 | ❌ 4 次 `400 input_invalid`，payload **逐字节相同**（317 条 messages） |
| req-29 ~ req-32 | 02:29:32 – 02:30:14 | ❌ 又 4 次 `400 input_invalid`，payload 逐字节相同（318 条 messages，末尾追加了一条用户消息） |
| req-33+ | 02:31:00 起 | ✅ 切换上游后同一历史通过（req-33 于 02:31:58 完成） |

对照组非常干净：req-24（成功）与 req-25（400）之间，请求体只新增了 3 条消息——**损坏的 assistant 消息 + 两条 tool 结果**（tool 结果是纯字符串）。唯一可疑项就是那条 assistant 消息。

另有一处值得注意：**8 次失败分属两个不同的 payload**（317 条与 318 条，两组内部各自逐字节相同），但两组都失败；不变量只有一条——**index 314 那条损坏的 assistant 消息在 8 次请求中逐字节一致地存在**。这排除了"某个 payload 特例"的解释，把失败精确锁定到该条消息上。

## 3. 问题一：step-5-preview 输出了损坏的 tool call

req-24 响应流拼装出的 assistant 消息（原样保存于会话历史）：

```json
{
  "role": "assistant",
  "content": "<user 的自然语言回复，内容与本故障无关，已略>…<tool_call>\n<function=replace_string_inFile>\nplaceholder\n</parameter>\n</function>\n</tool_call>",
  "reasoning": "…(4002 字)…",
  "reasoning_content": "…(同上 4002 字)…",
  "tool_calls": [
    {
      "id": "chatcmpl-tool-a5bd3ad435311872",
      "type": "function",
      "function": {
        "name": "replace_string_in_file",
        "arguments": "{\"filePath\": \"/home/<user>/<workspace>/test/<file>.mjs\", …}"  // 721 字节，合法 JSON，正常执行
      }
    },
    {
      "id": "chatcmpl-tool-b12bc137b2e71606",
      "type": "function",
      "function": {
        "name": "replace_string_inFile",   // ← 工具表里是 replace_string_in_file：少一个下划线还把 f 大写了
        "arguments": "{"                    // ← 仅 1 个字符：流在参数开头处截断
      }
    }
  ]
}
```

三个异常同时出现在这一条消息里：

1. **函数名畸形**：`replace_string_inFile` ≠ 工具表中的 `replace_string_in_file`。这不是网络截断能解释的形态——更像模型把调用名写错（并行第二个调用发生劣化）。客户端工具层按名查找失败，并在下一条 `role: tool` 消息中回传了错误（该错误结果也入了历史，逐字为 `ERROR: The tool "replace_string_inFile" does not exist`）。
2. **`arguments` 非法 JSON**：`json.loads` 报 `Expecting property name enclosed in double quotes: line 1 column 2 (char 1)`——流在吐出第一个 `{` 后中断。
3. **正文泄漏原始函数调用标记**：content 末尾出现完整一对 `<tool_call>` … `</tool_call>`，内部是 `<function=replace_string_inFile>` + 字面量 `placeholder` 参数——模型把本应走结构化通道的调用以文本形式又输出了一遍，且参数是占位符。

三个迹象共同指向**模型在该轮并行调用场景下发生输出劣化**，而非客户端网络问题（若是纯网络中断，函数名不会"写错"且正文不会带格式完好的伪标记）。

### 3.1 关键对照：仅函数名错不会触发 400，触发条件是 `arguments` 非法

同一份历史里还有**更早一条同类劣化**，但从未引发 400：

```json
// messages[42]（位于历史 index 42，早于本次故障窗口入库）
{ "role": "assistant", "tool_calls": [ { "function": {
    "name": "run_in_termrator",                       // 同样写错：应为 run_in_terminal
    "arguments": "{\"command\": \"<shell 命令，已略>\", … }"   // 但参数完整合法
} } ] }
// 下一条 role: tool 回传：ERROR: The tool "run_in_termrator" does not exist
```

这两条的差别只有一个：**参数是否合法 JSON**。

| 消息 | 函数名 | `arguments` | StepFun 结局 |
|---|---|---|---|
| `messages[42]` | ❌ `run_in_termrator` | ✅ 合法 JSON | **被接受**（该消息在故障窗口之前若干次请求中已入库，那几次请求均成功） |
| `messages[314]` | ❌ `replace_string_inFile` | ❌ `"{"` | **400**（8 次全部失败） |

结论收窄得非常干净：**函数名不在工具表中、以及下一条 `role: tool` 的错误文本，本身都不被拒；被拒的是 `arguments` 非法 JSON 这一个字段。** 另请注意函数名畸变在同一会话内已出现 **2 次**（`run_in_termrator`、`replace_string_inFile`），并非孤立事件。

## 4. 问题二：API 以无定位信息的通用 400 拒绝整个请求

上游原始响应（8 次完全一致）：

```json
{ "error": { "message": "The input you provided is invalid", "type": "input_invalid" } }
```

- **不可定位**：317–318 条消息、96 个工具、约 998 KB 的请求体里，错误不指明是哪条消息、哪个 tool_call、哪个字段非法。客户端只能全量二分排查（本次就是这么定位的）。
- **不可恢复**：`input_invalid` 是确定性错误，客户端重试 8 次全部失败；但 API 不提供任何"跳过/修复该条消息"的路径，会话只能废弃或换上游。
- **响应头不一致（小问题）**：错误体是 JSON，但 `Content-Type` 为 `text/plain; charset=utf-8`。
- **错误体无服务端关联 ID**：`{"error":{"message":…,"type":…}}` 中没有 request id 字段；客户端日志亦未记录响应头，故我们这侧无法把任何请求映射到贵方记录。**可用的关联信息是时间窗**：2026-09-20 02:27:18–02:30:14 (UTC+8)，`model=step-5-preview`，`POST https://api.stepfun.com/v1/chat/completions`，共 8 次，均 400。（用户错误中显示的 `8439d0c3-…` 由 VS Code 客户端生成，扩展日志中不出现。）

## 5. 最小复现

> 说明：以下为**建议复现步骤**，我们本侧无可用 API key（密钥存于客户端凭据引用中，未向终端暴露），**未实际向贵方端点发过测试请求**。复现 A 的预期基于 §2–§3.1 的差分推断（317/318 条消息中唯一的参数级缺陷；且同历史中"仅函数名错但参数合法"的消息被接受），若贵方试跑结果不同，请以贵方结果为准并告知，我们可补充现场 body。

**复现 A（API 校验行为）**——向 `/v1/chat/completions`（step-5-preview）发送任意请求，messages 中包含：

```json
{
  "role": "assistant",
  "content": "",
  "tool_calls": [
    { "id": "call_x", "type": "function",
      "function": { "name": "any_registered_tool", "arguments": "{" } }
  ]
}
```

→ 预期返回 `400 input_invalid`，无字段级定位。**若同样报错，则单条 `arguments` 即可毒化整个会话；若通过，则触发条件更复杂（见下方推断）。**

**复现 B（模型产出劣化）**——让 step-5-preview 在单轮内输出多个并行 tool call（本次现场是长参数编辑类调用 + 会话已 300+ 消息）。req-24 即在正常使用中触发，无需刻意构造。

**旁证（非贵方端点）**——同一份含损坏消息的历史在 `openai-responses` 通道被正常接受，说明问题不在"历史语义异常"，而在参数级结构校验。

## 6. 对 StepFun 侧的建议

1. **流式出口与 API 入口自洽**：模型流式吐出的 tool call 最终要过 API 自己的校验。建议在 SSE 出口对完整拼装的 `name`/`arguments` 做同一套校验：不合法就地修复（补全 JSON）或截断该调用，避免"上一轮输出、下一轮被拒"。
2. **错误信息携带路径**：`input_invalid` 类错误应指明 `messages[314].tool_calls[1].function.arguments: invalid JSON at char 1` 之类定位，客户端才能自愈。
3. **错误响应规范化**：`Content-Type: application/json`；响应体/头中返回服务端 request id 便于报障关联。
4. **（可选）区分错误码**：对"历史消息中的 tool_call 参数损坏"给出更具体的 code（如 `invalid_tool_call_arguments`），客户端可据此做定向修复而不是整轮作废。

## 7. 客户端侧观察（非 StepFun 范畴，仅同步）

客户端扩展（unify-chat-provider）确也未校验就把损坏调用入库并原样重放，已单独反馈其作者建议加出站消毒。但这不影响本次主诉：**损坏数据的源头是 step-5-preview 的输出，拒绝重放的也是 StepFun API**——两者自洽后，此类会话死亡即不会发生。

## 8. 附录：现场数据

- 日志：`~/.vscode-server/data/logs/20260920T021604/exthost1/SmallMain.vscode-unify-chat-provider/`（error 级别含完整 `Provider Request Body` 与上游响应；req-25–28 在 `Unify Chat Provider.1.log`，req-29–32 在 `Unify Chat Provider.log`）
- 请求体逐条校验脚本与输出（全历史仅 1 条非法）：

```python
import json
req = json.JSONDecoder().raw_decode(open("req-body.json", encoding="utf-8").read())[0]
for i, m in enumerate(req["messages"]):
    for tc in (m.get("tool_calls") or []):
        try: json.loads(tc["function"]["arguments"])
        except Exception as e: print(i, tc["function"]["name"], repr(tc["function"]["arguments"]), e)
# 输出：314 replace_string_inFile '{' Expecting property name enclosed in double quotes: line 1 column 2 (char 1)
```

- 规模与分布（req-25 实测）：messages **317**（req-29–32 为 318，末尾多一条用户消息）＝ system 1 / user **13** / assistant 134 / tool 169；tools **96**；紧凑 JSON **997,995 字节**（日志格式化后 1,074,514 字节）。
- **全量结构体检结果**（除上述 1 条外无其它异常，这是把失败归因到该条消息的关键依据）：
  - 未知字段：0；content 既非 string 也非数组：0；多模态 content 部件均合法
  - `content: null` 共 63 条，**全部是带 `tool_calls` 的 assistant 消息**（OpenAI 规范允许，非异常）
  - tool 消息缺 `tool_call_id` / content 非字符串：0
  - `tool_calls` 共 169 个，id 全唯一；tool 结果 169 条，与调用 **一一配对无孤儿**
  - 函数名不在工具表中的 tool_call 共 **2 个**：`messages[42]`（`run_in_termrator`，**参数合法，在它入库后的请求中被正常接受**）与 `messages[314]`（`replace_string_inFile`，**参数非法，触发 400**）
  - 带 `reasoning`／`reasoning_content` 的 assistant 消息 90/134 条（前期已成功的请求同样带该字段，可排除"未知字段被拒"）
- 工具定义：96 个为 VS Code 内置工具 + MCP（firecrawl、github、playwright 等），**8 次失败请求中逐字节一致**；同一会话此前 24 次请求均成功，可排除工具 schema 本身被拒。
