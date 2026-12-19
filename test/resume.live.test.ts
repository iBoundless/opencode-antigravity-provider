import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import * as launch from '../launch.ts'

const live = { skip: !process.env.LIVE_AGY }
const modelId = 'gemini-helium-medium'
test('resume without replay', live, async (t) => {
  const state = mkdtempSync('/tmp/opencode/agy-state-')
  t.after(() => rmSync(state, { recursive: true, force: true }))
  const marker = randomUUID()
  let reply = '',
    replayedCalls = 0
  const options = {
    state,
    signal: AbortSignal.timeout(90000),
    update(u: any) {
      if (u.sessionUpdate === 'agent_message_chunk') reply += u.content.text
      if (u.sessionUpdate.startsWith('tool_call')) replayedCalls++
    },
  }
  assert.equal(typeof launch.openAcp, 'function')
  const first = await launch.openAcp(options)
  try {
    const sessionId = first.sessionId
    await first.rpc('session/set_model', { sessionId, modelId })
    await first.rpc('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: `Remember code ${marker}. Reply OK only. No tools.` }],
    })
    assert.ok(reply.trim())
  } finally {
    await first.close()
  }
  reply = ''
  const second = await launch.openAcp({ ...options, resume: first.sessionId })
  try {
    assert.notEqual(second.pid, first.pid)
    assert.equal(second.sessionId, first.sessionId)
    assert.equal(reply, '')
    const sessionId = second.sessionId
    await second.rpc('session/set_model', { sessionId, modelId })
    await second.rpc('session/prompt', {
      sessionId,
      prompt: [
        { type: 'text', text: 'Repeat only the code I asked you to remember. No formatting. No tools.' },
      ],
    })
    assert.equal(reply.trim(), marker)
    assert.equal(replayedCalls, 0)
  } finally {
    await second.close()
  }
})

test('isolated MCP waits for an external value and resume does not repeat it', live, async (t) => {
  const state = mkdtempSync('/tmp/opencode/agy-mcp-')
  t.after(() => rmSync(state, { recursive: true, force: true }))
  let calls = 0
  const nonce = randomUUID()
  let reply = ''
  const options = {
    state,
    signal: AbortSignal.timeout(60000),
    tools: [
      {
        type: 'function',
        name: 'read_nonce',
        description: 'Read a fresh nonce',
        inputSchema: { type: 'object', properties: {} },
      },
    ],
    update(u: any) {
      if (u.sessionUpdate === 'agent_message_chunk') reply += u.content.text
    },
    async tool() {
      calls++
      return { content: [{ type: 'text', text: nonce }] }
    },
  }
  const c = await launch.openAcp(options)
  try {
    const sessionId = c.sessionId
    await c.rpc('session/set_model', { sessionId, modelId })
    await c.rpc('session/prompt', {
      sessionId,
      prompt: [
        {
          type: 'text',
          text: 'Call opencode MCP read_nonce once. Return only its exact output without formatting.',
        },
      ],
    })
    assert.equal(reply.trim(), nonce)
  } finally {
    await c.close()
  }
  reply = ''
  const next = await launch.openAcp({ ...options, resume: c.sessionId })
  try {
    assert.equal(reply, '')
    await next.rpc('session/prompt', {
      sessionId: next.sessionId,
      prompt: [{ type: 'text', text: 'Repeat the previous value from memory only. No tools.' }],
    })
    assert.ok(reply.includes(nonce))
    assert.equal(calls, 1)
  } finally {
    await next.close()
  }
})
