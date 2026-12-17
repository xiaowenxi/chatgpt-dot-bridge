import { VALID_EFFORTS } from "./constants.mjs"

const recent = []

export function logEffortDowngrade(channel, model, requested, actual, log = console.log) {
  if (requested === actual || !VALID_EFFORTS.includes(requested)) return
  log(`[${channel}] 档位降级：请求 ${requested}，实际 ${actual}（模型 ${model} 不支持 ${requested}）`)
}

export function recentRequests() {
  return recent.map(row => ({ ...row, elapsed: row.elapsed ?? Date.now() - row.start }))
}

export async function diagnose(entry, parsed, route, effort, signal, execute) {
  const row = {
    entry, route, start: Date.now(), status: "进行中",
    model: parsed.model, protocol: parsed.protocol,
    requested: parsed.explicitEffort ? parsed.requestedEffort : "默认",
    effort: VALID_EFFORTS.includes(effort) ? effort : null,
    tools: null,
  }
  recent.unshift(row)
  if (recent.length > 10) recent.pop()

  function finish(status) {
    if (row.elapsed != null) return
    row.elapsed = Date.now() - row.start
    row.status = status
    signal?.removeEventListener("abort", abort)
  }
  const abort = () => finish("已取消")
  if (signal?.aborted) abort()
  else signal?.addEventListener("abort", abort, { once: true })
  let completed = false
  try {
    const response = await execute(({ model, toolCalls }) => {
      completed = true
      row.effectiveModel = model
      row.tools = toolCalls?.length ?? 0
    })
    // Console probes receive the Orbit chat result directly.
    if (!(response instanceof Response)) {
      finish("完成")
      return response
    }
    if (route === "Orbit 工具") {
      const actual = response.headers.get("x-orbit-session-effort")
      if (VALID_EFFORTS.includes(actual)) row.effort = actual
      const calls = response.headers.get("x-orbit-tool-count")
      if (calls !== null) row.tools = Number(calls)
    }
    if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      finish(response.ok ? "完成" : "HTTP " + response.status)
      return response
    }
    const reader = response.body.getReader()
    const stream = new ReadableStream({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) {
            finish(completed || route === "Orbit 工具" ? "完成" : "未确认完成")
            controller.close()
          } else {
            controller.enqueue(value)
          }
        } catch (error) {
          finish("流中断")
          controller.error(error)
        }
      },
      cancel(reason) {
        abort()
        return reader.cancel(reason)
      },
    })
    return new Response(stream, response)
  } catch (error) {
    finish(signal?.aborted ? "已取消" : "失败")
    throw error
  }
}
