import test from 'node:test'
import assert from 'node:assert/strict'
import { supported, modelLimit } from '../index.ts'

test('declares the context window agy reports instead of a small fixed one', () => {
  // agy acp usage_update: Gemini 1048576, Claude 1000000.
  assert.equal(modelLimit.context, 1000000)
})

test('activates on any Linux host with agy and bubblewrap, never elsewhere', () => {
  assert.equal(supported('darwin', [process.execPath]), false)
  assert.equal(supported('linux', ['/missing/agy']), false)
  assert.equal(supported('linux', [process.execPath]), true)
})
