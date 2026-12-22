import test from "node:test"
import assert from "node:assert/strict"
import plugin from "../dist/index.js"
import { fakeHost, flush, waitFor } from "./host.mjs"
import { serverFixture } from "./fixture.mjs"

/** 调用一个已注册工具并提供真实的调用隔离字段。 */
function execute(host, name, input, sessionID, agent = "build", id = name + Math.random()) {
  return host.tools.get(name).execute(input, {
    sessionID, agent, id, messageID: "message-" + id, signal: new AbortController().signal,
    progress: async () => {}, tool: { call: async () => { throw Error("unexpected nested call") } },
  })
}

/** 等待指定表单出现后由测试模拟用户选择，验证授权前副作用为零。 */
async function answerNextForm(host, sessionID, decision) {
  await flush()
  const form = [...host.forms.values()].find(item => item.sessionID === sessionID &&
    item.metadata?.gymcraftRequestId && item.state.status === "pending")
  assert.ok(form, "应出现待确认表单")
  await host.ctx.session.form.reply({ sessionID, formID: form.id, answer: { decision } })
}

/** 验证 OpenCode 主 Agent 的完整游戏循环、双会话与子代理隔离。 */
test("OpenCode 2 表单授权、临时观测与双会话隔离", async t => {
  const { cwd, log } = await serverFixture(t, { until: 1, spaces: [["jump", "noop"], ["jump"]] })
  const host = fakeHost(cwd)
  const cleanup = await plugin.setup(host.ctx)
  t.after(cleanup)
  for (const name of ["gymcraft_list_environments", "gymcraft_status", "gymcraft_start", "gymcraft_stop", "gymcraft_execute_action"]) {
    assert.ok(host.tools.has(name), name)
    assert.equal(host.tools.get(name).options.codemode, false)
  }
  await execute(host, "gymcraft_list_environments", {}, "s1", "build", "list")
  assert.equal(log.lists, 1)
  const getsBeforeStatus = host.infos.size
  await execute(host, "gymcraft_status", {}, "s1", "build", "status")
  assert.equal(host.infos.size, getsBeforeStatus)

  const denied = execute(host, "gymcraft_start", { entity_uuid: "test", task: "TASK" }, "s1", "build", "denied")
  await answerNextForm(host, "s1", "deny")
  assert.match((await denied).content, /未批准/)
  assert.equal(log.connects.length, 0)

  const started = execute(host, "gymcraft_start", { entity_uuid: "test", task: "TASK" }, "s1", "build", "start")
  await answerNextForm(host, "s1", "allow")
  assert.match((await started).content, /已启动/)
  assert.equal(log.connects.length, 1)
  assert.equal(log.resets.length, 1)
  assert.equal(host.prompts.length, 0)

  const result = { role: "tool", content: [{ type: "tool-result", toolCallId: "start",
    toolName: "gymcraft_start", output: { type: "text", value: "STARTED" } }] }
  const event = { sessionID: "s1", agent: "build", messages: [result], tools: { read: { description: "read" } } }
  host.context(event)
  assert.match(event.tools.gymcraft_execute_action.description, /\/noop/)
  assert.match(event.messages[0].content[0].output.value, /STATE_0!/)
  assert.equal(result.content[0].output.value, "STARTED")
  const otherContext = { sessionID: "s1", agent: "other", messages: [result], tools: {} }
  host.context(otherContext)
  assert.equal(otherContext.tools.gymcraft_execute_action, undefined)
  assert.equal(otherContext.messages[0], result)
  await assert.rejects(execute(host, "gymcraft_execute_action", { actions: "/jump" }, "s1", "other"), /不拥有/)
  assert.equal(log.steps.length, 0)

  const action = await execute(host, "gymcraft_execute_action", { actions: "/jump" }, "s1", "build", "action")
  assert.match(action.content, /FEEDBACK_1!/)
  assert.equal(log.steps.length, 1)
  const terminal = { sessionID: "s1", agent: "build", messages: [{ role: "user", content: [] }], tools: {} }
  host.context(terminal)
  assert.equal(terminal.tools.gymcraft_execute_action, undefined)
  assert.equal(terminal.messages.at(-1).role, "user")
  assert.match(terminal.messages.at(-1).content.at(-1).text, /STATE_1!/)
  host.events.push({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  await flush()
  const settled = { sessionID: "s1", agent: "build", messages: [{ role: "user", content: [] }], tools: {} }
  host.context(settled)
  assert.equal(settled.messages.length, 1)

  const deniedStop = execute(host, "gymcraft_stop", {}, "s1", "build", "stop-denied")
  await answerNextForm(host, "s1", "deny")
  assert.match((await deniedStop).content, /未批准/)
  assert.equal(log.closes, 0)
  const stopped = execute(host, "gymcraft_stop", {}, "s1", "build", "stop")
  await answerNextForm(host, "s1", "allow")
  await stopped
  assert.equal(log.closes, 1)

  const second = execute(host, "gymcraft_start", { entity_uuid: "test" }, "s2", "build", "start-s2")
  await answerNextForm(host, "s2", "allow")
  await second
  assert.equal(log.connects.length, 2)
  const secondContext = { sessionID: "s2", agent: "build", messages: [], tools: {} }
  host.context(secondContext)
  assert.doesNotMatch(secondContext.tools.gymcraft_execute_action.description, /\/noop/)
  host.events.push({ type: "session.deleted", data: { sessionID: "s1" } })
  await flush()
  assert.equal(log.closes, 1)
  host.events.push({ type: "session.deleted", data: { sessionID: "s2" } })
  await waitFor(() => log.closes === 2)
  assert.equal(log.closes, 2)

  host.infos.set("child", { id: "child", parentID: "s2", agent: "task", time: {} })
  await assert.rejects(execute(host, "gymcraft_start", { entity_uuid: "test" }, "child", "task", "child-start"), /子代理/)
  assert.equal(log.connects.length, 2)
})

/** 验证服务端命令用表单回执，手动 start 仅提交一次实际任务。 */
test("OpenCode 命令回执不唤醒模型，手动启动沿用投递参数", async t => {
  const { cwd, log } = await serverFixture(t)
  const host = fakeHost(cwd)
  const cleanup = await plugin.setup(host.ctx)
  t.after(cleanup)
  const command = host.commands.get("gymcraft")
  await command.execute({ sessionID: "s1", prompt: { text: "status" }, delivery: "immediate" })
  assert.equal(host.receipts.length, 1)
  assert.equal(host.prompts.length, 0)
  await command.execute({ sessionID: "s1", prompt: { text: "list" }, delivery: "immediate" })
  assert.equal(host.receipts.length, 2)
  assert.equal(log.lists, 1)
  assert.equal(host.prompts.length, 0)

  const starting = command.execute({ sessionID: "s1", prompt: { text: "start --entity test MANUAL_TASK", files: ["attachment"] },
    delivery: "queued" })
  await answerNextForm(host, "s1", "allow")
  await starting
  assert.equal(log.connects.length, 1)
  assert.equal(log.resets.length, 1)
  assert.equal(host.prompts.length, 1)
  assert.equal(host.prompts[0].text, "MANUAL_TASK")
  assert.equal(host.prompts[0].delivery, "queued")
  assert.deepEqual(host.prompts[0].files, ["attachment"])
  await cleanup()
  assert.equal(log.closes, 1)
})
