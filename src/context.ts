import type { GameFrame } from "gymcraft-llm"

/** 当前请求唯一观测块的明确边界。 */
export function observationBlock(frame: GameFrame): string {
  return "\n<gymcraft-observation frame=" + frame.id + ">\n" + (frame.initial ?? frame.state) +
    "\n</gymcraft-observation>"
}

/** 仅修改 OpenCode 当前请求的消息副本，不写入会话历史。 */
export function injectOpenCodeObservation<T extends { role: string; content?: unknown }>(messages: T[],
  frame?: GameFrame): T[] {
  if (!frame) return messages
  if (!messages.length) return [fallback(frame) as unknown as T]
  const last = messages.at(-1)!
  if (last.role === "user") return [...messages.slice(0, -1), appendUserText(last, observationBlock(frame))]
  if (trailingTools(messages) === 1) {
    const expanded = appendGameResult(last, observationBlock(frame))
    if (expanded) return [...messages.slice(0, -1), expanded]
  }
  return [...messages, fallback(frame) as unknown as T]
}

/** 计算末尾连续工具消息，多个结果不能任意选择注入目标。 */
function trailingTools(messages: { role: string }[]): number {
  let count = 0
  for (let index = messages.length - 1; index >= 0 && messages[index].role === "tool"; index--) count++
  return count
}

/** 在用户文本末尾追加观测，保留原内容块。 */
function appendUserText<T extends { content?: unknown }>(message: T, text: string): T {
  if (typeof message.content === "string") return { ...message, content: message.content + text }
  if (Array.isArray(message.content)) return { ...message, content: [...message.content, { type: "text", text }] }
  return { ...message, content: [{ type: "text", text }] }
}

/** 仅扩充单个 GymCraft tool-result 的 output 文本，保留 toolCallId 和配对关系。 */
function appendGameResult<T extends { role: string; content?: unknown }>(message: T, text: string): T | undefined {
  if (message.role !== "tool" || !Array.isArray(message.content) || message.content.length !== 1) return undefined
  const part = message.content[0] as {
    type?: string; toolName?: string; name?: string; output?: { type?: string; value?: unknown }
  }
  if (part.type !== "tool-result" || !(part.toolName ?? part.name)?.startsWith("gymcraft_") || !part.output) return undefined
  if (part.output.type === "text" && typeof part.output.value === "string") {
    return { ...message, content: [{ ...part, output: { ...part.output, value: part.output.value + text } }] }
  }
  if (part.output.type === "content" && Array.isArray(part.output.value)) {
    return { ...message, content: [{ ...part, output: { ...part.output,
      value: [...part.output.value, { type: "text", text }] } }] }
  }
  return undefined
}

/** 其他工具或复杂结果使用临时用户角色观测。 */
function fallback(frame: GameFrame) {
  return { role: "user", content: [{ type: "text", text: observationBlock(frame).trimStart() }] }
}
