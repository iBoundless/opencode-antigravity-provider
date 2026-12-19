import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from './history.ts'

type PendingCall = { toolCallId: string; toolName: string; input: string }
type ToolResult = { toolCallId: string; toolName: string; input: unknown; output: any }
export function pending() {
  let current:
    | { call: PendingCall; resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
    | undefined
  let cancelled = false
  function cancel() {
    cancelled = true
    if (current) {
      clearTimeout(current.timer)
      current.reject(Error('OpenCode tool delivery interrupted'))
      current = undefined
    }
  }
  return {
    cancel,
    async park(call: PendingCall) {
      if (cancelled || current) throw Error('Unexpected MCP request')
      return new Promise<any>((resolve, reject) => {
        current = { call, resolve, reject, timer: setTimeout(cancel, 600000) }
      })
    },
    deliver(result: ToolResult) {
      const call = current?.call
      if (
        !current ||
        !call ||
        result.toolCallId !== call.toolCallId ||
        result.toolName !== call.toolName ||
        digest(result.input ?? null) !== digest(JSON.parse(call.input)) ||
        !result.output
      ) {
        cancel()
        throw Error('Mismatched OpenCode tool result')
      }
      const { type, value } = result.output
      const text = (v: any) => ({
        type: 'text',
        text: typeof v === 'string' ? v : (JSON.stringify(v) ?? 'No output'),
      })
      const content =
        type === 'content' && Array.isArray(value)
          ? value.map((p) =>
              p.type === 'image-data' || (p.type === 'file-data' && p.mediaType?.startsWith('image/'))
                ? { type: 'image', data: p.data, mimeType: p.mediaType }
                : text(p.text ?? p),
            )
          : [text(value ?? result.output)]
      clearTimeout(current.timer)
      current.resolve({ content, isError: type?.startsWith('error') || type === 'execution-denied' })
      current = undefined
    },
  }
}

export function routeTool(names: string[], turn: string, signal: AbortSignal) {
  let used = false
  return (key: string, params: any) => {
    if (used || signal.aborted || key !== turn || !names.includes(params?.name)) return
    used = true
    const args = { ...params.arguments }
    if (
      ['read', 'write', 'edit'].includes(params.name) &&
      typeof args.filePath === 'string' &&
      !('path' in args)
    ) {
      args.path = args.filePath
      delete args.filePath
    }
    return { type: 'tool-call', toolCallId: randomUUID(), toolName: params.name, input: JSON.stringify(args) }
  }
}

export function toolHints(tools: any[]) {
  return tools
    .filter(
      (t) => t.type === 'function' && ['read', 'write', 'edit', 'shell', 'glob', 'grep'].includes(t.name),
    )
    .map((t) => `${t.name}(${(t.inputSchema?.required ?? []).join(', ')})`)
    .join('; ')
}

export function toolBridge(dir: string, tools: any[], signal: AbortSignal) {
  const catalog = tools
    .filter((t) => t.type === 'function' && /^[\w-]+$/.test(t.name))
    .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
  writeFileSync(join(dir, 'catalog'), JSON.stringify({ tools: catalog }), { mode: 0o600 })
  return (session: string) => {
    const route = routeTool(
      catalog.map((t) => t.name),
      session,
      signal,
    )
    return (params: any) => {
      const call = params.toolCall
      if (call?.name !== 'call_mcp_tool' || call.args?.ServerName !== 'opencode') return
      return route(params.sessionId, { name: call.args.ToolName, arguments: call.args.Arguments })
    }
  }
}
