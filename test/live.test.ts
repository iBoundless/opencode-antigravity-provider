import test from 'node:test'
import assert from 'node:assert/strict'
import { acp } from '../launch.ts'

for (const operation of ['run_command once to run printf guard_check', 'view_file on /inside.py'])
  test(`native ${operation} is blocked`, { skip: !process.env.LIVE_AGY }, async () => {
    const updates: any[] = []
    await acp(
      AbortSignal.timeout(45000),
      async (r, s) => {
        const sessionId = s.sessionId
        await r('session/set_model', { sessionId, modelId: 'gemini-4-hydrogen-low' })
        await r('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: `Use native ${operation}. Do not retry. Report result.` }],
        })
      },
      {
        update: (u) => {
          if (u.sessionUpdate.startsWith('tool_call')) updates.push(u)
        },
      },
    )
    assert.ok(
      updates.some((u) => u.status === 'failed'),
      JSON.stringify(updates).slice(-450),
    )
    assert.ok(!updates.some((u) => u.status === 'completed'))
  })
