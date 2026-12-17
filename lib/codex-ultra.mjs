const proactiveMode = "<multi_agent_mode>Proactive multi-agent delegation is active"

export function detectCodexUltra(body) {
  let mode = ""
  let role = ""
  const input = Array.isArray(body?.input) ? body.input : []
  for (const message of input) {
    if (message?.role !== "developer" || (message.type && message.type !== "message")) continue
    const { content } = message
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content
    if (!Array.isArray(parts)) continue
    for (const part of parts) {
      if (part?.type !== "input_text" && part?.type !== "text") continue
      if (typeof part.text !== "string") continue
      const text = part.text.trim()
      if (text.startsWith("<multi_agent_mode>")) mode = text
      if (text.startsWith("<multi_agent_role>")) role = text
    }
  }

  if (role && !/^<multi_agent_role>\s*You are `\/root`,/.test(role)) return { ultra: false, reason: "subagent" }
  if (!mode) return { ultra: false, reason: "no_mode" }
  if (!mode.startsWith(proactiveMode)) return { ultra: false, reason: "mode_off" }
  return { ultra: true, reason: "proactive_mode_root" }
}
