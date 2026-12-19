import test from 'node:test'
import assert from 'node:assert/strict'
import { routeTool } from '../tools.ts'
import * as tools from '../tools.ts'
const call = { toolCallId: 'unique', toolName: 'write', input: '{"path":"a"}' }
const result = {
  toolCallId: 'unique',
  toolName: 'write',
  input: { path: 'a' },
  output: { type: 'error-text', value: 'denied' },
}
test('denial returned once; duplicates rejected', async () => {
  const gate = tools.pending()
  const waiting = gate.park(call)
  gate.deliver(result)
  assert.deepEqual(await waiting, { isError: true, content: [{ type: 'text', text: 'denied' }] })
  assert.throws(() => gate.deliver(result))
})
for (const change of [{ toolCallId: 'foreign' }, { input: { path: 'b' } }, { toolName: 'read' }])
  test('wrong result invalidates pending call ' + JSON.stringify(change), async () => {
    const gate = tools.pending()
    const waiting = gate.park(call)
    assert.throws(() => gate.deliver({ ...result, ...change }))
    await assert.rejects(waiting)
  })

test('documents actual required parameter names for the model', () => {
  assert.match(
    tools.toolHints?.([
      { name: 'write', type: 'function', inputSchema: { required: ['path', 'content'] } },
    ]) ?? '',
    /write\(path, content\)/,
  )
})

test('only one matching tool request per active turn', () => {
  const call = { name: 'write', arguments: { filePath: 'x', content: 'test' } }
  const controller = new AbortController()
  const route = routeTool(['write'], 'current', controller.signal)
  assert.equal(route('other', call), undefined)
  assert.equal(route('current', { ...call, name: 'shell' }), undefined)
  const proposed = route('current', call)
  assert.equal(proposed?.toolName, 'write')
  assert.deepEqual(JSON.parse(proposed!.input), { path: 'x', content: 'test' })
  assert.equal(route('current', call), undefined)
  const next = routeTool(['write'], 'next', controller.signal)
  controller.abort()
  assert.equal(next('next', call), undefined)
})
