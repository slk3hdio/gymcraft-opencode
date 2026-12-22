import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server, ServerCredentials } from "@grpc/grpc-js"
import { ConnectResponse, ResetResponse, StepResponse, GymEnvServiceService } from "../node_modules/gymcraft/dist/generated/gymcraft/gym/rpc/env_service.js"

/** 启动记录完整的本地模拟环境，并创建只位于 .gymcraft 下的项目配置。 */
export async function serverFixture(t, { until = 0, onStep, spaces } = {}) {
  const server = new Server()
  const log = { connects: [], lists: 0, resets: [], steps: [], closes: 0 }
  server.addService(GymEnvServiceService, {
    listEnvironments(_call, done) {
      log.lists++
      done(null, { environments: [{ entityUuid: "test", envType: "gymcraft:test", connected: false }] })
    },
    connect({ request }, done) {
      log.connects.push(request)
      const names = spaces?.[log.connects.length - 1] ?? ["jump", "noop"]
      done(null, ConnectResponse.create({ protocolVersion: 2, sessionId: "game-" + log.connects.length, entityUuid: request.entityUuid,
        actionSpace: { components: names.map(name => ({ componentId: "gymcraft:" + name })) } }))
    },
    reset({ request }, done) {
      log.resets.push(request)
      done(null, ResetResponse.create({ observation: { header: {}, self: { name: "STATE_0!" } } }))
    },
    async step({ request }, done) {
      const n = log.steps.push(request)
      if (onStep) return onStep({ request, n, done })
      done(null, StepResponse.create({
        observation: { header: { gameTick: BigInt(n), lastActionStatus: "COMPLETED", lastActionDescription: "FEEDBACK_" + n + "!" },
          self: { name: "STATE_" + n + "!", x: -1.1, y: 75, z: 2.9, health: 18, maxHealth: 20 } },
        reward: 1234567, info: { internal: "SECRET_INFO" }, terminated: until > 0 && n === until,
      }))
    },
    closeSession(_call, done) { log.closes++; done(null, { closed: true }) },
  })
  const port = await new Promise((resolve, reject) => server.bindAsync("127.0.0.1:0", ServerCredentials.createInsecure(),
    (error, value) => error ? reject(error) : resolve(value)))
  const cwd = mkdtempSync(join(tmpdir(), "gymcraft-llm-test-"))
  mkdirSync(join(cwd, ".gymcraft"))
  const address = "127.0.0.1:" + port
  writeFileSync(join(cwd, ".gymcraft", "environment.toml"), '[environment]\naddress="' + address + '"\n[reset]\nseed=0\n')
  writeFileSync(join(cwd, ".gymcraft", "llm.toml"), 'task="TEST_TASK"\ndefault_timeout_seconds=8\n')
  t.after(() => { server.forceShutdown(); rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  return { cwd, log, address, server }
}

/** 返回可显式完成的一次异步授权。 */
export function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

/** 等待宏任务，让已经进入队列的调用暴露其副作用。 */
export function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}
