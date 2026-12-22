import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createServer } from "node:http"
import { createServer as createNetServer } from "node:net"
import { writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { OpenCode } from "@opencode/client"
import { serverFixture } from "../fixture.mjs"

const cleanup = []
const { cwd, log } = await serverFixture({ after: fn => cleanup.push(fn) })
const requests = []

/** 返回 OpenAI Chat Completions 格式的脚本响应并记录实际模型输入。 */
async function scriptModel(request, response) {
  let text = ""
  for await (const chunk of request) text += chunk
  const body = JSON.parse(text)
  const index = requests.push(body) - 1
  const call = index === 0 ? { name: "gymcraft_start", arguments: { entity_uuid: "test", task: "OPENCODE_TASK" } }
    : index === 1 ? { name: "gymcraft_execute_action", arguments: { actions: "/jump" } }
      : index === 2 ? { name: "gymcraft_stop", arguments: {} } : undefined
  if (body.stream) {
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" })
    const delta = call ? { role: "assistant", content: null, tool_calls: [{
      index: 0, id: "opencode-call-" + index, type: "function",
      function: { name: call.name, arguments: JSON.stringify(call.arguments) },
    }] } : { role: "assistant", content: "OPENCODE_DONE" }
    const chunk = { id: "chatcmpl-" + index, object: "chat.completion.chunk", created: 1, model: "game-loop",
      choices: [{ index: 0, delta, finish_reason: null }] }
    response.write("data: " + JSON.stringify(chunk) + "\n\n")
    const finish = { id: "chatcmpl-" + index, object: "chat.completion.chunk", created: 1, model: "game-loop",
      choices: [{ index: 0, delta: {}, finish_reason: call ? "tool_calls" : "stop" }] }
    response.write("data: " + JSON.stringify(finish) + "\n\n")
    response.end("data: [DONE]\n\n")
    return
  }
  const message = call ? { role: "assistant", content: null, tool_calls: [{
    id: "opencode-call-" + index, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) },
  }] } : { role: "assistant", content: "OPENCODE_DONE" }
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ id: "chatcmpl-" + index, object: "chat.completion", created: 1, model: "game-loop",
    choices: [{ index: 0, message, finish_reason: call ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } }))
}

const modelServer = createServer((request, response) => {
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    void scriptModel(request, response).catch(error => {
      response.writeHead(500, { "content-type": "application/json" })
      response.end(JSON.stringify({ error: { message: error.message } }))
    })
    return
  }
  if (request.url === "/v1/models") {
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ object: "list", data: [{ id: "game-loop", object: "model", created: 1, owned_by: "scripted" }] }))
    return
  }
  response.writeHead(404).end()
})
await new Promise(resolveListen => modelServer.listen(0, "127.0.0.1", resolveListen))
const modelAddress = modelServer.address()
const baseURL = "http://127.0.0.1:" + modelAddress.port + "/v1"
writeFileSync(join(cwd, "opencode.json"), JSON.stringify({
  $schema: "https://opencode.ai/config.json",
  model: "scripted/game-loop",
  providers: { scripted: {
    name: "Scripted", env: ["SCRIPTED_API_KEY"], package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL, apiKey: "{env:SCRIPTED_API_KEY}" },
    models: { "game-loop": { name: "Scripted Game Loop", capabilities: { tools: true } } },
  } },
  plugins: [resolve(".")],
}, null, 2))

const portServer = createNetServer()
await new Promise(resolveListen => portServer.listen(0, "127.0.0.1", resolveListen))
const port = portServer.address().port
await new Promise(resolveClose => portServer.close(resolveClose))
const executable = resolve("node_modules/@opencode/cli/bin/opencode.exe")
const host = spawn(executable, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
  cwd, env: { ...process.env, SCRIPTED_API_KEY: "test" }, stdio: ["ignore", "pipe", "pipe"],
})
let hostOutput = ""
host.stdout.on("data", chunk => { hostOutput += chunk })
host.stderr.on("data", chunk => { hostOutput += chunk })
const exited = new Promise((resolveExit, reject) => {
  host.on("error", reject)
  host.on("exit", code => resolveExit(code))
})
let client
let sessionID
try {
  let ready = false
  for (let attempt = 0; attempt < 300 && !ready; attempt++) {
    if (host.exitCode !== null) break
    const password = /server password (\S+)/.exec(hostOutput)?.[1]
    if (password) {
      const authorization = "Basic " + Buffer.from("opencode:" + password).toString("base64")
      client = OpenCode.make({ baseUrl: "http://127.0.0.1:" + port, headers: { Authorization: authorization } })
      try { await client.server.info(); ready = true } catch { await new Promise(resolveWait => setTimeout(resolveWait, 100)) }
    } else await new Promise(resolveWait => setTimeout(resolveWait, 100))
  }
  assert.equal(ready, true, "OpenCode 服务未启动\n" + hostOutput)
  const plugins = await client.plugin.list()
  assert.ok(JSON.stringify(plugins).includes("gymcraft"), "GymCraft 插件未加载\n" + hostOutput)
  const session = await client.session.create({ title: "GymCraft RPC smoke",
    model: { providerID: "scripted", id: "game-loop" }, location: { directory: cwd } })
  sessionID = session.id
  await client.session.prompt({ sessionID, text: "Run the scripted GymCraft loop" })
  const answered = new Set()
  const deadline = Date.now() + 20000
  while ((requests.length < 4 || answered.size < 2 || log.closes < 1) && Date.now() < deadline) {
    const forms = await client.session.form.list({ sessionID })
    for (const form of forms) {
      if (!form.metadata?.gymcraftRequestId || answered.has(form.id)) continue
      if (answered.size === 0) {
        assert.equal(log.connects.length, 0)
        assert.equal(log.resets.length, 0)
      } else {
        assert.equal(log.resets.length, 1)
        assert.equal(log.steps.length, 1)
      }
      await client.session.form.reply({ sessionID, formID: form.id, answer: { decision: "allow" } })
      answered.add(form.id)
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 50))
  }
  assert.equal(answered.size, 2, "未完成两次表单授权\n" + hostOutput)
  assert.equal(requests.length, 4, "脚本模型请求次数错误\n" + hostOutput)
  assert.equal(log.connects.length, 1)
  assert.equal(log.resets.length, 1)
  assert.equal(log.steps.length, 1)
  assert.equal(log.closes, 1)
  const bodies = requests.map(request => JSON.stringify(request.messages))
  assert.match(bodies[1], /STATE_0!/)
  assert.match(bodies[2], /STATE_1!/)
  assert.match(bodies[2], /FEEDBACK_1!/)
  assert.doesNotMatch(bodies[3], /STATE_1!/)
  for (const body of bodies) assert.doesNotMatch(body, /SECRET_INFO|1234567/)
  const tools = requests.map(request => JSON.stringify(request.tools ?? []))
  assert.equal(tools[0].includes("gymcraft_execute_action"), false)
  assert.equal(tools[1].includes("gymcraft_execute_action"), true)
  assert.equal(tools[2].includes("gymcraft_execute_action"), true)
  assert.equal(tools[3].includes("gymcraft_execute_action"), false)
  console.log("OpenCode 2.6.6 真实服务循环通过：2 次表单授权、1 次 Reset、1 次 Step、1 次 CloseSession")
} catch (error) {
  console.error(hostOutput)
  throw error
} finally {
  if (sessionID) await client.session.remove({ sessionID }).catch(() => undefined)
  host.kill()
  await Promise.race([exited, new Promise(resolveWait => setTimeout(resolveWait, 10000))])
  await new Promise(resolveClose => modelServer.close(resolveClose))
  for (const fn of cleanup) await fn()
}
