/** 可控 OpenCode 事件队列，支持表单回复和会话事件。 */
class Events {
  queue = []
  waiting = []

  push(event) {
    const waiting = this.waiting.shift()
    if (waiting) waiting(event)
    else this.queue.push(event)
  }

  subscribe({ signal }) {
    const next = () => this.queue.length ? Promise.resolve(this.queue.shift()) : new Promise(resolve => this.waiting.push(resolve))
    signal.addEventListener("abort", () => this.push(undefined), { once: true })
    return (async function * (events) {
      while (true) {
        const event = await next()
        if (!event) return
        yield event
      }
    })(this)
  }
}

/** 创建实现 OpenCode 2.6.6 关键领域的模拟宿主。 */
export function fakeHost(cwd) {
  const tools = new Map()
  const commands = new Map()
  const forms = new Map()
  const infos = new Map()
  const events = new Events()
  const prompts = []
  const receipts = []
  let contextHook
  const toolEditor = { add(definition) { tools.set(definition.name, definition) } }
  const commandEditor = { add(definition) { commands.set(definition.name, definition) } }
  const form = {
    async create(input) {
      const detail = { ...input, id: input.id ?? "receipt-" + forms.size, state: { status: "pending" } }
      forms.set(detail.id, detail)
      if (input.metadata?.gymcraftReceipt) receipts.push(detail)
      events.push({ type: "form.created", data: { form: detail } })
      return detail
    },
    async get({ sessionID, formID }) {
      const detail = forms.get(formID)
      if (!detail || detail.sessionID !== sessionID) throw Error("form not found")
      return detail
    },
    async reply({ sessionID, formID, answer }) {
      const detail = await form.get({ sessionID, formID })
      detail.state = { status: "answered", answer }
      events.push({ type: "form.replied", data: { id: formID, sessionID, answer } })
    },
    async cancel({ sessionID, formID, message }) {
      const detail = await form.get({ sessionID, formID })
      detail.state = { status: "cancelled", message }
      events.push({ type: "form.cancelled", data: { id: formID, sessionID } })
    },
  }
  const ctx = {
    location: { directory: cwd },
    tool: { async transform(apply) { apply(toolEditor) } },
    command: { async transform(apply) { apply(commandEditor) } },
    session: {
      form,
      async get({ sessionID }) {
        if (!infos.has(sessionID)) infos.set(sessionID, { id: sessionID, agent: "build", time: {} })
        return infos.get(sessionID)
      },
      async prompt(input) { prompts.push(input); return {} },
      async hook(name, handler) {
        if (name !== "context") throw Error("unexpected hook")
        contextHook = handler
        return { async dispose() { contextHook = undefined } }
      },
    },
    event: { subscribe: options => events.subscribe(options) },
  }
  return { ctx, tools, commands, forms, infos, events, prompts, receipts,
    context: event => contextHook(event) }
}

/** 等待事件队列与授权回调完成一轮处理。 */
export function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** 等待异步事件副作用完成，避免依赖固定休眠时长。 */
export async function waitFor(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw Error("等待异步条件超时")
}
