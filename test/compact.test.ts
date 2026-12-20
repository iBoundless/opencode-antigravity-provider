import { test } from 'node:test'
import assert from 'node:assert/strict'
import { turnContext, PROMPT_LIMIT } from '../history.ts'
import { compactPrompt } from '../compact.ts'

test('large tool output cannot block the next user turn', () => {
  const result = turnContext([
    { role: 'system', content: 'rules' },
    { role: 'user', content: 'original task' },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolName: 'shell',
          output: { type: 'text', value: 'start-log' + '日志'.repeat(200000) + 'exit code 1' },
        },
      ],
    },
    { role: 'user', content: 'latest request' },
  ])
  for (const part of ['rules', 'original task', 'start-log', 'exit code 1', 'latest request'])
    assert.ok(result.includes(part))
  assert.ok(Buffer.byteLength(result) <= PROMPT_LIMIT)
})

test('compaction includes the entire transcript once, preserves raw template and retry', async () => {
  const transcript = 'FIRST\n' + 'строка🟠'.repeat(65000) + '\nLAST'
  const template = 'Summarize\n<template>\n## Objective\n## Work State\n</template>'
  const chunks: string[] = []
  const result = await compactPrompt(
    [
      { role: 'system', content: 'rules' },
      { role: 'user', content: [{ type: 'text', text: transcript }] },
      { role: 'user', content: [{ type: 'text', text: template }] },
      { role: 'user', content: [{ type: 'text', text: 'retry exactly' }] },
    ],
    async (text) => {
      assert.ok(Buffer.byteLength(text) <= PROMPT_LIMIT)
      chunks.push(text)
      return `summary ${chunks.length}`
    },
  )
  assert.equal(chunks.join(''), transcript)
  assert.ok(result.includes(template))
  assert.ok(result.includes('retry exactly'))
  assert.ok(result.includes(`summary ${chunks.length}`))
  // The template comes last, so the whole prompt must survive agy truncation.
  assert.ok(Buffer.byteLength(result) <= PROMPT_LIMIT)
  assert.ok(!result.includes('Answer its last request'))
})
