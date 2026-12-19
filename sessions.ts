import { rmSync, statSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { delta, digest, fingerprints, turnPrompt, type ChatMessage } from './history.ts'
import { acquire, stateRoot, sweep, type Lease, type SessionKey } from './state.ts'
import { openAcp } from './launch.ts'
import { pending, toolHints } from './tools.ts'

type Step = {
  key: SessionKey
  messages: ChatMessage[]
  tools: any[]
  modelId: string
  signal: AbortSignal
  update: (u: any) => void
}
type Connection = Awaited<ReturnType<typeof openAcp>>
type Entry = {
  chat: string
  lease: Lease
  connection?: Connection
  abort: AbortController
  gate: ReturnType<typeof pending>
  compat: string
  prefix: string[]
  parked?: any
  timer?: NodeJS.Timeout
  expires: number
  update: (u: any) => void
  text: string
  ticket: ReturnType<typeof Promise.withResolvers<any>>
}
export function account() {
  try {
    const email = JSON.parse(
      readFileSync(join(homedir(), '.gemini/antigravity-cli/antigravity-oauth-token'), 'utf8'),
    ).id_token_email
    if (typeof email === 'string' && email) return digest(email)
  } catch {}
}
const interrupted =
  'Antigravity tool delivery interrupted. The operation may have run. Check the result before continuing.'
// The tail answering a parked call is exactly its tool call and matching result.
function parkedResult(tail: ChatMessage[], parked: any) {
  if (tail.some((m) => !['assistant', 'tool'].includes(m.role))) return
  const parts = tail.flatMap((m) => (typeof m.content === 'string' ? [] : m.content))
  const calls = parts.filter((p) => p.type === 'tool-call')
  const results = parts.filter((p) => p.type === 'tool-result')
  if (calls.length !== 1 || results.length !== 1) return
  const [call, result] = [calls[0], results[0]]
  if (call.toolCallId !== result.toolCallId || call.toolName !== result.toolName) return
  if (call.toolCallId !== parked.toolCallId || call.toolName !== parked.toolName) return
  return { call, result }
}
export function createSessions(root = stateRoot, open = openAcp) {
  const entries = new Map<string, Entry>()
  const busy = new Set<string>()
  let disposed = false
  sweep(root)
  async function drop(id: string, e: Entry) {
    if (entries.get(id) !== e) return
    entries.delete(id)
    clearTimeout(e.timer)
    e.abort.abort()
    e.gate.cancel()
    try {
      await e.connection?.close()
    } finally {
      e.lease.release()
    }
  }
  async function expire(now = Date.now()) {
    for (const [id, e] of entries) if (!busy.has(id) && e.expires <= now) await drop(id, e)
  }
  async function start(id: string, r: Step, compat: string) {
    const lease = await acquire(r.key, root)
    const state = join(lease.path, 'data')
    const cp = lease.read()
    const e: Entry = {
      chat: r.key.chat,
      lease,
      compat,
      abort: new AbortController(),
      gate: pending(),
      prefix: [],
      expires: Infinity,
      update: r.update,
      text: '',
      ticket: Promise.withResolvers(),
    }
    entries.set(id, e)
    const options = {
      state,
      tools: r.tools,
      signal: e.abort.signal,
      update(u: any) {
        if (u.sessionUpdate === 'agent_message_chunk') e.text += u.content?.text ?? ''
        e.update(u)
      },
      tool(part: any) {
        if (e.parked || e.abort.signal.aborted) throw Error('Unexpected MCP call')
        e.parked = part
        const result = e.gate.park(part)
        e.ticket.resolve(part)
        return result
      },
    }
    const resume = cp?.compat === compat && delta(r.messages, cp)?.length ? cp.id : undefined
    lease.save({ id: resume ?? '', compat, prefix: [], dirty: true })
    if (resume) {
      try {
        e.connection = await open({ ...options, resume })
        e.prefix = cp!.prefix
      } catch {
        e.abort.signal.throwIfAborted()
      }
    }
    if (!e.connection) {
      rmSync(state, { recursive: true, force: true })
      e.connection = await open(options)
    }
    await e.connection.rpc('session/set_model', { sessionId: e.connection.sessionId, modelId: r.modelId })
    return e
  }
  async function step(r: Step) {
    const id = digest(r.key)
    if (disposed || busy.has(id)) throw Error('Antigravity session busy or closed')
    busy.add(id)
    let e = entries.get(id)
    // Only a failed attempt to hand a result to a live parked call is uncertain.
    // Any other lost parked call is rebuilt from OpenCode's history, which already
    // holds the executed tool result, so nothing runs twice.
    let delivering = false
    const abort = () => entries.get(id)?.abort.abort()
    r.signal.addEventListener('abort', abort, { once: true })
    try {
      r.signal.throwIfAborted()
      const compat = digest([statSync(join(homedir(), '.local/bin/agy')).mtimeMs, r.modelId, r.tools])
      if (e) {
        clearTimeout(e.timer)
        const tail = delta(r.messages, e)
        delivering = !!e.parked && e.compat === compat && !!tail && !!parkedResult(tail, e.parked)
        if (!delivering && (e.parked || e.compat !== compat || !tail?.length)) {
          await drop(id, e)
          e = undefined
        }
      }
      if (!e) e = await start(id, r, compat)
      r.signal.throwIfAborted()
      const entry = e
      const conn = e.connection!
      e.update = r.update
      e.text = ''
      e.ticket = Promise.withResolvers()
      const tail = delta(r.messages, e)!
      e.prefix = fingerprints(r.messages)
      e.lease.save({ id: conn.sessionId, compat, prefix: e.prefix, dirty: true })
      if (delivering) {
        const { call, result } = parkedResult(tail, e.parked)!
        e.parked = undefined
        e.gate.deliver({ ...result, input: call.input })
      } else {
        const prompt = turnPrompt(tail)
        prompt[0].text =
          `OpenCode MCP required arguments: ${toolHints(r.tools)}. Use path, never filePath.\nAll rows before the final user request are prior history.\n` +
          prompt[0].text
        conn.rpc('session/prompt', { sessionId: conn.sessionId, prompt }).then(
          (result) => {
            if (entry.parked) {
              void drop(id, entry)
              return
            }
            entry.ticket.resolve(result)
          },
          (err) => {
            entry.ticket.reject(err)
            if (entry.parked) void drop(id, entry)
          },
        )
      }
      const result = await e.ticket.promise
      r.signal.throwIfAborted()
      if (!e.parked) {
        if (result.stopReason !== 'end_turn' || !e.text.trim())
          throw Error(`Incomplete ACP reply: ${result.stopReason}`)
        e.prefix.push(...fingerprints([{ role: 'assistant', content: e.text }]))
        e.lease.save({ id: conn.sessionId, compat, prefix: e.prefix, dirty: false })
      }
      const timeout = e.parked ? 600000 : 900000
      e.expires = Date.now() + timeout
      e.timer = setTimeout(() => void expire(), timeout)
      e.timer.unref()
      return result
    } catch (err) {
      const active = entries.get(id)
      if (active) await drop(id, active)
      if (delivering) throw Error(interrupted, { cause: err })
      throw err
    } finally {
      r.signal.removeEventListener('abort', abort)
      busy.delete(id)
    }
  }
  return {
    step,
    expire,
    async interrupt(chat: string) {
      for (const [id, e] of entries) if (e.chat === chat && e.parked) await drop(id, e)
    },
    async remove(chat: string) {
      for (const [id, e] of entries) if (e.chat === chat) await drop(id, e)
      sweep(root, chat)
    },
    async dispose() {
      disposed = true
      await Promise.all([...entries].map(([id, e]) => drop(id, e)))
    },
  }
}
