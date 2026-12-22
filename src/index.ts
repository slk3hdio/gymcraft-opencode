import { Plugin } from "@opencode/plugin"
import type { Context as PluginContext } from "@opencode/plugin/promise/plugin"
import type { ToolContext } from "@opencode/plugin/promise/tool"
import type { CommandInvocation } from "@opencode/plugin/promise/command"
import type { SessionContext } from "@opencode/plugin/promise/session"
import { SessionController, type ConfirmationOutcome, type ConfirmationRequest } from "gymcraft-llm"
import { injectOpenCodeObservation } from "./context.js"

const ACTION_TOOL = "gymcraft_execute_action"
const CONFIRM_TIMEOUT = 60_000
const EMPTY_INPUT = { type: "object", properties: {}, additionalProperties: false } as const
const ACTION_INPUT = {
  type: "object", properties: { actions: { type: "string", description: "One /command per line" } },
  required: ["actions"], additionalProperties: false,
} as const
const START_INPUT = {
  type: "object",
  properties: {
    entity_uuid: { type: "string", description: "Full entity UUID; otherwise use project configuration" },
    task: { type: "string", description: "Task for this run" },
  },
  additionalProperties: false,
} as const

type HostEvent = { type: string; data: Record<string, unknown> }
interface SessionState {
  readonly controller: SessionController
  ownerAgent?: string
  terminalSummaryPending: boolean
}
interface PendingForm {
  readonly sessionID: string
  readonly resolve: () => void
}

/** GymCraft OpenCode 2 服务端插件，按插件实例和 sessionID 隔离游戏。 */
export default Plugin.define({
  id: "gymcraft",
  async setup(ctx: PluginContext) {
    const sessions = new Map<string, SessionState>()
    const children = new Set<string>()
    const pendingForms = new Map<string, PendingForm>()
    const subscription = new AbortController()
    let commandId = 1

    /** 返回会话状态并绑定一次性表单授权，不主动连接游戏。 */
    function stateOf(sessionID: string): SessionState {
      let state = sessions.get(sessionID)
      if (!state) {
        state = {
          controller: new SessionController({
            directory: ctx.location.directory,
            confirm: (request, signal) => confirmWithForm(sessionID, request, signal),
            hooks: {
              onGameChange: game => { if (!game && sessions.has(sessionID)) sessions.get(sessionID)!.terminalSummaryPending = false },
            },
          }),
          terminalSummaryPending: false,
        }
        sessions.set(sessionID, state)
      }
      return state
    }

    /** 校验当前调用不是子会话、后台任务或其他 Agent 的重放。 */
    function assertCall(call: ToolContext): SessionState {
      if (children.has(call.sessionID) || call.automation || call.codemode) throw Error("只允许当前会话的主 Agent 操作 GymCraft")
      const state = stateOf(call.sessionID)
      if (state.ownerAgent !== undefined && state.ownerAgent !== call.agent) throw Error("当前 Agent 不拥有此 GymCraft 会话")
      return state
    }

    /** 启动前额外读取宿主会话，拒绝已有 parentID 的子代理会话。 */
    async function assertMainSession(sessionID: string): Promise<void> {
      const info = await ctx.session.get({ sessionID })
      if (info.parentID) {
        children.add(sessionID)
        throw Error("子代理会话不能启动或控制 GymCraft")
      }
    }

    /** 创建并等待一次用户表单，插件自身从不调用 reply。 */
    async function confirmWithForm(sessionID: string, request: ConfirmationRequest,
      signal: AbortSignal): Promise<ConfirmationOutcome> {
      let formID: string
      const details = request.operation === "start"
        ? `服务：${request.address}\n实体：${request.entityUuid}\n任务：${request.task}\n` +
          `Reset：${JSON.stringify(request.resetOptions)}\n${request.impact}`
        : `实体：${request.entityUuid}\n当前步数：${request.steps}\n${request.impact}`
      let form
      try {
        form = await ctx.session.form.create({
          sessionID,
          title: request.operation === "start" ? "允许本次 GymCraft 启动？" : "允许本次 GymCraft 停止？",
          metadata: { gymcraftRequestId: request.requestId, operation: request.operation },
          fields: [{
            key: "decision", type: "string", title: "一次性 GymCraft 授权", description: details,
            required: true,
            options: [{ value: "allow", label: "允许本次" }, { value: "deny", label: "拒绝" }],
          }],
        })
        formID = form.id
      } catch (error) {
        console.warn("GymCraft 授权表单创建失败", error)
        return "unavailable"
      }
      const settled = new Promise<void>(resolve => {
        pendingForms.set(formID, { sessionID, resolve })
      })
      let timeout: ReturnType<typeof setTimeout> | undefined
      const abort = () => { pendingForms.get(formID)?.resolve() }
      signal.addEventListener("abort", abort, { once: true })
      timeout = setTimeout(abort, CONFIRM_TIMEOUT)
      try {
        await settled
        if (signal.aborted) return "cancelled"
        const detail = await ctx.session.form.get({ sessionID, formID: form.id })
        if (detail.sessionID !== sessionID) return "unavailable"
        if (detail.state.status === "answered") {
          return detail.state.answer.decision === "allow" ? "allowed-once" : "rejected"
        }
        return "cancelled"
      } catch {
        return "unavailable"
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener("abort", abort)
        pendingForms.delete(formID)
        const detail = await ctx.session.form.get({ sessionID, formID: form.id }).catch(() => undefined)
        if (detail?.state.status === "pending") {
          await ctx.session.form.cancel({ sessionID, formID: form.id, message: "授权请求已结束" }).catch(() => undefined)
        }
      }
    }

    /** 命令回执使用可见表单，不提交 prompt，也不唤醒模型。 */
    async function receipt(sessionID: string, title: string, text: string): Promise<void> {
      await ctx.session.form.create({
        sessionID, title, metadata: { gymcraftReceipt: true },
        fields: [{ key: "close", type: "string", title, description: text, required: true,
          options: [{ value: "close", label: "关闭" }] }],
      })
    }

    /** 注册四个管理工具和一个由 context 控制可见性的动作工具。 */
    await ctx.tool.transform(editor => {
      editor.add({
        name: "gymcraft_list_environments", description: "List environments at the configured project address.",
        input: EMPTY_INPUT, options: { codemode: false },
        async execute(_input, call) {
          assertCall(call)
          return { content: JSON.stringify(await stateOf(call.sessionID).controller.listEnvironments(call.signal)) }
        },
      })
      editor.add({
        name: "gymcraft_status", description: "Read this session's GymCraft status without an RPC.",
        input: EMPTY_INPUT, options: { codemode: false },
        async execute(_input, call) {
          const state = assertCall(call)
          return { content: JSON.stringify(state.controller.status()) }
        },
      })
      editor.add({
        name: "gymcraft_start", description: "Request one user-approved GymCraft start and one reset after approval.",
        input: START_INPUT, options: { codemode: false },
        async execute(input, call) {
          const state = assertCall(call)
          await assertMainSession(call.sessionID)
          const params = input as { entity_uuid?: string; task?: string }
          const started = await state.controller.start({
            entityUuid: params.entity_uuid, task: params.task, requestId: call.id,
          }, call.signal)
          if (started.ok) {
            state.ownerAgent = call.agent
            state.terminalSummaryPending = false
          }
          return { content: started.message }
        },
      })
      editor.add({
        name: "gymcraft_stop", description: "Request one separate user-approved stop without reset.",
        input: EMPTY_INPUT, options: { codemode: false },
        async execute(_input, call) {
          const state = assertCall(call)
          const stopped = await state.controller.stop({ requestId: call.id }, call.signal)
          if (stopped.ok) state.terminalSummaryPending = false
          return { content: stopped.message }
        },
      })
      editor.add({
        name: ACTION_TOOL, description: "Run one ordered GymCraft action batch after an approved start.",
        input: ACTION_INPUT, options: { codemode: false },
        async execute(input, call) {
          const state = assertCall(call)
          const executed = await state.controller.execute((input as { actions: string }).actions, call.id, call.signal)
          if (executed.ended) state.terminalSummaryPending = true
          return { content: executed.feedback }
        },
      })
    })

    /** 注册唯一斜杠命令，手动启动成功后才沿用原投递参数提交任务。 */
    await ctx.command.transform(editor => {
      editor.add({
        name: "gymcraft", description: "GymCraft: list | status | start [--entity UUID] [task] | stop",
        async execute(input: CommandInvocation) {
          const { sessionID } = input
          const args = input.prompt.text.trim()
          try {
            if (args === "list") {
              const state = stateOf(sessionID)
              await receipt(sessionID, "GymCraft 环境", JSON.stringify(await state.controller.listEnvironments()))
              return
            }
            if (args === "status" || !args) {
              await receipt(sessionID, "GymCraft 状态", JSON.stringify(stateOf(sessionID).controller.status()))
              return
            }
            if (args === "stop") {
              const state = stateOf(sessionID)
              const stopped = await state.controller.stop({ requestId: "command-stop-" + commandId++ })
              await receipt(sessionID, "GymCraft 停止", stopped.message)
              return
            }
            const match = /^start(?:\s+--entity\s+(\S+))?(?:\s+([\s\S]*))?$/.exec(args)
            if (!match) {
              await receipt(sessionID, "GymCraft", "Usage: /gymcraft list | status | start [--entity UUID] [task] | stop")
              return
            }
            const info = await ctx.session.get({ sessionID })
            if (info.parentID) throw Error("子代理会话不能启动 GymCraft")
            if (info.time.busy && (!info.time.idle || info.time.busy > info.time.idle)) {
              throw Error("请在 Agent 空闲时手动启动 GymCraft")
            }
            const state = stateOf(sessionID)
            const started = await state.controller.start({
              entityUuid: match[1], task: match[2], requestId: "command-start-" + commandId++,
            })
            if (!started.ok) {
              await receipt(sessionID, "GymCraft 启动", started.message)
              return
            }
            state.ownerAgent = info.agent
            state.terminalSummaryPending = false
            const task = state.controller.currentGame?.task
            if (task) await ctx.session.prompt({ ...input.prompt, sessionID, text: task, delivery: input.delivery })
          } catch (error) {
            await receipt(sessionID, "GymCraft", error instanceof Error ? error.message : String(error))
          }
        },
      })
    })

    /** 每个主 Agent 请求独立调整动作空间和临时观测，压缩、标题与 generate 不经过此钩子。 */
    const contextHook = await ctx.session.hook("context", (event: SessionContext) => {
      const state = sessions.get(event.sessionID)
      const owner = state && (!state.ownerAgent || state.ownerAgent === event.agent) && !children.has(event.sessionID)
      const game = owner ? state.controller.currentGame : undefined
      if (game && !game.snapshot().done) {
        event.tools[ACTION_TOOL] = { description: game.actionDescription, input: ACTION_INPUT }
      } else delete event.tools[ACTION_TOOL]
      if (!game || (game.snapshot().done && !state!.terminalSummaryPending)) return
      event.messages = injectOpenCodeObservation(event.messages, game.currentFrame())
    })

    /** 处理表单、步骤和会话生命周期事件，失败与中断不依赖 experimental.idle。 */
    function handleEvent(event: HostEvent): void {
      if (event.type === "form.replied" || event.type === "form.cancelled") {
        const data = event.data as unknown as { id: string; sessionID: string }
        const pending = pendingForms.get(data.id)
        if (pending?.sessionID === data.sessionID) pending.resolve()
        return
      }
      const sessionID = typeof event.data.sessionID === "string" ? event.data.sessionID : undefined
      if (!sessionID) return
      if (event.type === "session.created" && typeof event.data.parentID === "string") children.add(sessionID)
      const state = sessions.get(sessionID)
      if (event.type === "session.step.ended" && event.data.finish !== "error" && state) {
        const game = state.controller.currentGame
        const frame = game?.currentFrame()
        if (game && frame) game.acknowledge(frame.id)
      }
      if (["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted", "session.idle"]
        .includes(event.type) && state?.controller.currentGame?.snapshot().done) {
        state.terminalSummaryPending = false
      }
      if (event.type === "session.deleted" || event.type === "session.archived") void release(sessionID)
    }

    /** 释放一个会话及其待确认表单，迟到批准不能操作新局。 */
    async function release(sessionID: string): Promise<void> {
      for (const [id, pending] of pendingForms) {
        if (pending.sessionID === sessionID) {
          pending.resolve()
          pendingForms.delete(id)
        }
      }
      const state = sessions.get(sessionID)
      sessions.delete(sessionID)
      children.delete(sessionID)
      await state?.controller.dispose()
    }

    const events = (async () => {
      for await (const event of ctx.event.subscribe({ signal: subscription.signal })) {
        handleEvent(event as unknown as HostEvent)
      }
    })().catch(() => undefined)

    return async () => {
      subscription.abort()
      for (const pending of pendingForms.values()) pending.resolve()
      pendingForms.clear()
      await contextHook.dispose()
      await Promise.all(Array.from(sessions.keys(), release))
      await events
    }
  },
})
