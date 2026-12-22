import test from "node:test"
import assert from "node:assert/strict"
import { injectOpenCodeObservation } from "../dist/context.js"

const frame = { id: 3, step: 3, tick: "4", action: "/jump", details: "", state: "STATE_3" }

/** 验证只扩充游戏结果 output，其他工具结果原文与调用 ID 保持完整。 */
test("OpenCode 临时观测保持结构化工具结果配对", () => {
  const result = { role: "tool", content: [{ type: "tool-result", toolCallId: "call-1",
    toolName: "gymcraft_execute_action", output: { type: "text", value: "FEEDBACK" } }] }
  const injected = injectOpenCodeObservation([result], frame)
  const part = injected[0].content[0]
  assert.equal(part.toolCallId, "call-1")
  assert.match(part.output.value, /^FEEDBACK\n<gymcraft-observation/)
  assert.equal(result.content[0].output.value, "FEEDBACK")
  const other = { role: "tool", content: [{ type: "tool-result", toolCallId: "call-2",
    toolName: "read", output: { type: "text", value: "FILE" } }] }
  const mixed = injectOpenCodeObservation([result, other], frame)
  assert.equal(mixed[1], other)
  assert.equal(mixed.at(-1).role, "user")
  assert.match(mixed.at(-1).content[0].text, /STATE_3/)
  assert.equal(injectOpenCodeObservation([result], undefined)[0], result)
})
