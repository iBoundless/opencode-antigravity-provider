import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createSessions } from '../sessions.ts'
test('idle, restart, fork, compaction and live delta', async (t) => {
  const root = mkdtempSync('/tmp/opencode/test-manager-')
  let starts = 0,
    closed = 0
  const prompts: string[] = []
  const sessions = createSessions(root, async (o: any) => ({
    pid: ++starts,
    sessionId: o.resume ?? `s${starts}`,
    session: {},
    async close() {
      closed++
    },
    async rpc(method: string, p: any) {
      if (method === 'session/prompt') {
        prompts.push(p.prompt[0].text)
        o.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'reply' } })
      }
      return { stopReason: 'end_turn' }
    },
  }))
  t.after(async () => {
    await sessions.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const key = { chat: 'chat', directory: 'd', server: 's', project: 'p', account: 'a' }
  const messages = [{ role: 'user', content: 'old-secret' }]
  const step = async (chat = 'chat') => {
    await sessions.step({
      key: { ...key, chat },
      messages,
      tools: [],
      modelId: 'a',
      signal: new AbortController().signal,
      update() {},
    })
  }
  await step()
  messages.push({ role: 'assistant', content: 'reply' }, { role: 'user', content: 'new' })
  await step()
  assert.equal(starts, 1)
  assert.ok(!prompts[1].includes('old-secret'))
  await step('fork')
  assert.equal(starts, 2)
  assert.ok(prompts[2].includes('old-secret'))
  await sessions.expire(Date.now() + 900001)
  assert.equal(closed, 2)
  messages.push({ role: 'assistant', content: 'reply' }, { role: 'user', content: 'after restart' })
  await step()
  assert.ok(!prompts[3].includes('old-secret'))
  messages.splice(0, messages.length, { role: 'user', content: 'compacted' })
  await step()
  assert.equal(starts, 4)
})
test('parked write survives side call but not lost acknowledgement', async (t) => {
  const root = mkdtempSync('/tmp/opencode/test-manager-')
  let delivered = 0,
    writes = 0
  const sessions = createSessions(root, async (o: any) => ({
    pid: 1,
    sessionId: 'abc',
    session: {},
    async close() {},
    async rpc(method: string) {
      if (method === 'session/prompt') {
        writes++
        await o.tool({ type: 'tool-call', toolCallId: 'id', toolName: 'write', input: '{}' })
        delivered++
        throw Error('disconnect')
      }
      return {}
    },
  }))
  t.after(async () => {
    await sessions.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  const key = { chat: 'chat', directory: 'd', server: 's', project: 'p', account: 'a' }
  const req = {
    key,
    messages: [{ role: 'user', content: 'write' }] as any[],
    tools: [],
    modelId: 'a',
    signal: new AbortController().signal,
    update() {},
  }
  const part = await sessions.step(req)
  assert.equal(part.type, 'tool-call')
  assert.equal(delivered, 0)
  req.messages.push(
    { role: 'assistant', content: [{ ...part, input: {} }] },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'id', toolName: 'write', output: { type: 'text', value: 'ok' } },
      ],
    },
  )
  await assert.rejects(sessions.step(req), /delivery/)
  assert.equal(delivered, 1)
  assert.equal(writes, 1)
  req.messages.push({ role: 'user', content: 'new request' })
  await sessions.step(req)
  await sessions.interrupt('chat')
  assert.equal(delivered, 1)
})

// A parked call can be lost without a failed delivery: the plugin instance is
// recreated, an event drops it, or the offered tools change. OpenCode already
// ran the tool, so continue from its history instead of failing the turn.
for (const lose of ['new instance', 'tools changed'])
  test(`lost parked call (${lose}) continues from OpenCode history without redelivery`, async (t) => {
    const root = mkdtempSync('/tmp/opencode/test-manager-')
    const prompts: string[] = []
    let deliveries = 0
    const open = async (o: any) => ({
      pid: 1,
      sessionId: `s${prompts.length}`,
      session: {},
      async close() {},
      async rpc(method: string, p: any) {
        if (method !== 'session/prompt') return {}
        prompts.push(p.prompt[0].text)
        if (prompts.length === 1) {
          await o.tool({ type: 'tool-call', toolCallId: 'id', toolName: 'shell', input: '{"command":"ls"}' })
          deliveries++
          return { stopReason: 'end_turn' }
        }
        o.update({ sessionUpdate: 'agent_message_chunk', content: { text: 'continued' } })
        return { stopReason: 'end_turn' }
      },
    })
    let sessions = createSessions(root, open)
    t.after(async () => {
      await sessions.dispose()
      rmSync(root, { recursive: true, force: true })
    })
    const key = { chat: 'chat', directory: 'd', server: 's', project: 'p', account: 'a' }
    const req = {
      key,
      messages: [{ role: 'user', content: 'list files' }] as any[],
      tools: [{ type: 'function', name: 'shell' }] as any[],
      modelId: 'a',
      signal: new AbortController().signal,
      update() {},
    }
    const part: any = await sessions.step(req)
    assert.equal(part.type, 'tool-call')
    if (lose === 'new instance') {
      await sessions.dispose()
      sessions = createSessions(root, open)
    } else req.tools = [...req.tools, { type: 'function', name: 'browser' }]
    req.messages.push(
      { role: 'assistant', content: [{ ...part, input: { command: 'ls' } }] },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'id',
            toolName: 'shell',
            output: { type: 'text', value: 'RESULT-731' },
          },
        ],
      },
    )
    const result: any = await sessions.step(req)
    assert.equal(result.stopReason, 'end_turn')
    assert.equal(deliveries, 0)
    assert.equal(prompts.length, 2)
    assert.match(prompts[1], /RESULT-731/)
    assert.match(prompts[1], /list files/)
  })
