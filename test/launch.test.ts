import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as launch from '../launch.ts'

test('allows only the cloud endpoint over TLS', () => {
  for (const target of [
    'localhost:49374',
    '127.0.0.1:443',
    'daily-cloudcode-pa.googleapis.com.example.org:443',
    'daily-cloudcode-pa.googleapis.com:80',
  ])
    assert.equal(launch.permitted?.(target), false)
  assert.equal(launch.permitted?.('daily-cloudcode-pa.googleapis.com:443'), true)
})
test('no unsandboxed fallback', async () => {
  await assert.rejects(launch.listModels(AbortSignal.timeout(5000), '/missing/bwrap'), /ENOENT/)
})

test('isolates project, settings, environment and host network', async () => {
  const { launchArgs } = await import('../launch.ts')
  const probe = spawnSync(
    '/usr/bin/bwrap',
    [
      ...launchArgs(),
      '/usr/bin/python3',
      '-c',
      `
import os,json
print(json.dumps([os.path.exists(${JSON.stringify(fileURLToPath(import.meta.url))}),
 os.access('/work',os.W_OK),os.readlink('/proc/self/ns/net'),
 os.getenv("TEST_SECRET"),os.path.exists(${JSON.stringify(join(homedir(), '.gemini/config/mcp_config.json'))})]))`,
    ],
    { encoding: 'utf8', env: { ...process.env, TEST_SECRET: 'no' } },
  )
  assert.equal(probe.status, 0, probe.stderr)
  const [marker, write, net, secret, mcp] = JSON.parse(probe.stdout)
  assert.equal(marker, false)
  assert.equal(write, false)
  assert.notEqual(net, readlinkSync('/proc/self/ns/net'))
  assert.equal(secret, null)
  assert.equal(mcp, false)
})
