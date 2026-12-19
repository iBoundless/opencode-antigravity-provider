import test from 'node:test'
import assert from 'node:assert/strict'
import { supported } from '../index.ts'

test('activates on any Linux host with agy and bubblewrap, never elsewhere', () => {
  assert.equal(supported('darwin', [process.execPath]), false)
  assert.equal(supported('linux', ['/missing/agy']), false)
  assert.equal(supported('linux', [process.execPath]), true)
})
