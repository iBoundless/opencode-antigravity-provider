import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, writeFileSync, utimesSync } from 'node:fs'
import { acquire, sweep } from '../state.ts'
import { spawnSync } from 'node:child_process'
import { renameSync, mkdirSync } from 'node:fs'
import { delta, fingerprints, digest } from '../history.ts'
test('changed image, rollback and A-B-A', () => {
  const image = (data: string) => ({
    role: 'user',
    content: [{ type: 'file', filename: 'same', mediaType: 'image/png', data }],
  })
  const cp = { prefix: fingerprints([image('AAAA')]) }
  const missed = [
    { role: 'assistant', content: 'external' },
    { role: 'user', content: 'now' },
  ]
  assert.deepEqual(delta([image('AAAA'), ...missed], cp), missed)
  assert.equal(delta([image('BBBB')], cp), null)
  assert.equal(delta([], cp), null)
  assert.equal(delta([{ ...image('AAAA'), role: 'assistant' }], cp), null)
  assert.equal(digest({ a: 1, b: 2 }), digest({ b: 2, a: 1 }))
  assert.notEqual(digest({ tools: ['a'] }), digest({ tools: ['b'] }))
})
test('locked eviction, dirty or corrupt metadata and account separation', async (t) => {
  const root = mkdtempSync('/tmp/opencode/agy-lock-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const key = { server: 's', project: 'p', directory: 'd', chat: 'c', account: 'a' }
  const a = await acquire(key, root)
  const b = await acquire({ ...key, account: 'b' }, root)
  assert.notEqual(a.path, b.path)
  assert.equal(spawnSync('flock', ['-n', a.path, 'true']).status, 1)
  renameSync(b.path, b.path + '.old')
  mkdirSync(b.path, { mode: 0o700 })
  assert.throws(() => b.save({ id: 'stale', compat: '', dirty: true, prefix: [] }), /changed/)
  b.release()
  await assert.rejects(acquire(key, root), /busy/)
  a.save({ id: 'abc', compat: digest('x'), prefix: [digest('hello')], dirty: false })
  assert.equal(a.read()?.id, 'abc')
  a.save({ ...a.read()!, dirty: true })
  assert.equal(a.read(), null)
  writeFileSync(a.path + '/record', '{')
  assert.equal(a.read(), null)
  utimesSync(a.path, 0, 0)
  sweep(root)
  assert.ok(existsSync(a.path))
  a.release()
  sweep(root)
  assert.ok(!existsSync(a.path))
})
