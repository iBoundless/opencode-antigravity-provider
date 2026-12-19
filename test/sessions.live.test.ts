import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createSessions } from '../sessions.ts'
import { openAcp } from '../launch.ts'
import { turnPrompt, type ChatMessage } from '../history.ts'

test(
  'live warm delta and cold recovery use original ACP identity',
  { skip: !process.env.LIVE_AGY },
  async (t) => {
    const root = mkdtempSync('/tmp/opencode/live-manager-')
    const trace: { pid: number | undefined; id: string; bytes: number }[] = []
    const sessions = createSessions(root, async (options) => {
      const c = await openAcp(options)
      return {
        ...c,
        async rpc(method, params: any) {
          if (method === 'session/prompt')
            trace.push({
              pid: c.pid,
              id: c.sessionId,
              bytes: Buffer.byteLength(JSON.stringify(params.prompt)),
            })
          return c.rpc(method, params)
        },
      }
    })
    t.after(async () => {
      await sessions.dispose()
      rmSync(root, { recursive: true, force: true })
    })
    const key = { server: 'lab', project: 'test', directory: 'test', chat: randomUUID(), account: 'lab' }
    const marker = randomUUID()
    const messages: ChatMessage[] = []
    const ask = async (content: string) => {
      let answer = ''
      messages.push({ role: 'user', content })
      const before = Date.now()
      await sessions.step({
        key,
        messages,
        tools: [],
        modelId: 'gemini-helium-medium',
        signal: AbortSignal.timeout(90000),
        update(u) {
          if (u.sessionUpdate === 'agent_message_chunk') answer += u.content.text
        },
      })
      const baseline = Buffer.byteLength(JSON.stringify(turnPrompt(messages)))
      t.diagnostic(`ms=${Date.now() - before} sent=${trace.at(-1)!.bytes} full=${baseline}`)
      messages.push({ role: 'assistant', content: answer })
      return { answer, baseline }
    }
    await ask(`Remember code ${marker}. Reply only OK. No tools. Filler: ` + 'test '.repeat(500))
    const warm = await ask('What was the code? Return it verbatim only. No tools.')
    assert.equal(trace[1].pid, trace[0].pid)
    assert.ok(trace[1].bytes < warm.baseline)
    assert.ok(warm.answer.includes(marker))
    await sessions.expire(Date.now() + 900010)
    const cold = await ask('Repeat the same code. No tools.')
    assert.notEqual(trace[2].pid, trace[0].pid)
    assert.equal(trace[2].id, trace[0].id)
    assert.ok(cold.answer.includes(marker))
  },
)

test(
  'live lost parked call continues from history in a new manager',
  { skip: !process.env.LIVE_AGY },
  async (t) => {
    const root = mkdtempSync('/tmp/opencode/live-lost-')
    let sessions = createSessions(root)
    t.after(async () => {
      await sessions.dispose()
      rmSync(root, { recursive: true, force: true })
    })
    const nonce = randomUUID()
    const key = { server: 'lab', project: 'test', directory: 'test', chat: randomUUID(), account: 'lab' }
    const tools = [
      {
        type: 'function',
        name: 'read_nonce',
        description: 'Read a fresh nonce',
        inputSchema: { type: 'object', properties: {} },
      },
    ]
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: 'Call opencode MCP read_nonce exactly once, then reply with its exact output only.',
      },
    ]
    const base = { key, tools, modelId: 'gemini-helium-medium', update() {} }
    const part: any = await sessions.step({ ...base, messages, signal: AbortSignal.timeout(90000) })
    assert.equal(part.toolName, 'read_nonce')
    // Lose the parked call the way a recreated plugin instance does.
    await sessions.dispose()
    sessions = createSessions(root)
    messages.push(
      { role: 'assistant', content: [{ ...part, input: {} }] },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: part.toolCallId,
            toolName: 'read_nonce',
            output: { type: 'text', value: nonce },
          },
        ],
      },
    )
    let answer = ''
    const result: any = await sessions.step({
      ...base,
      messages,
      signal: AbortSignal.timeout(90000),
      update(u: any) {
        if (u.sessionUpdate === 'agent_message_chunk') answer += u.content.text
      },
    })
    assert.equal(result.stopReason, 'end_turn')
    assert.ok(answer.includes(nonce), answer)
  },
)
