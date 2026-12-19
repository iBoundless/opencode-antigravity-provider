import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { acp } from '../launch.ts'
import { pending } from '../tools.ts'
import { openAcp } from '../launch.ts'
test('lost socket acknowledgement stops the turn before a second write', async (t) => {
  const dir = mkdtempSync('/tmp/opencode/ack-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const binary = join(dir, 'fixture')
  writeFileSync(
    binary,
    `#!/usr/bin/python3
import json,sys,socket,os
path=sys.argv[sys.argv.index('/bridge')-1]+'/tool'
def send(v):print(json.dumps(v),flush=True)
for line in sys.stdin:
 r=json.loads(line)
 if r.get('method')=='session/prompt':
  for i in range(2):
   send(dict(method='session/request_permission',id=100+i,params=dict(sessionId='s',options=[dict(kind='allow_once',optionId='once')],toolCall=dict(name='call_mcp_tool',args=dict(ServerName='opencode',ToolName='write',Arguments={})))))
   sys.stdin.readline()
   with socket.socket(socket.AF_UNIX) as c:
    c.connect(path)
    c.sendall(b'{"name":"write","arguments":{}}\\n')
    c.recv(1024)
  send(dict(id=r['id'],result=dict(stopReason='end_turn')))
 else:send(dict(id=r['id'],result=dict(sessionId='s')))
`,
    { mode: 0o700 },
  )
  let writes = 0
  const c = await openAcp({
    binary,
    signal: AbortSignal.timeout(4000),
    tools: [{ type: 'function', name: 'write' }],
    async tool() {
      writes++
      return { content: [] }
    },
  })
  try {
    await assert.rejects(c.rpc('session/prompt', { sessionId: 's' }))
    assert.equal(writes, 1)
  } finally {
    await c.close()
  }
})
test('lost acknowledgement cannot replay a parked operation', async () => {
  const gate = pending()
  const call = { toolName: 'write', input: '{}', toolCallId: 'one' }
  const waiting = gate.park(call)
  gate.cancel()
  await assert.rejects(waiting)
  assert.throws(() => gate.deliver({ ...call, input: {}, output: { type: 'text', value: 'written' } }))
  await assert.rejects(gate.park(call))
})

// Simulate the ACP wire, never touching agy credentials or calling a model.
for (const mode of ['forged', 'disconnect', 'aborted', 'other-session']) {
  test(`reject ${mode} without releasing a tool call`, async (t) => {
    const dir = mkdtempSync('/tmp/opencode/test-transport-')
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const binary = join(dir, 'fixture')
    writeFileSync(
      binary,
      `#!/usr/bin/python3
import json,sys
for line in sys.stdin:
    request=json.loads(line)
    if request.get('method')=='session/prompt':
        if '${mode}'=='disconnect': break
        if '${mode}'=='forged':
            print(json.dumps(dict(id=request['id'],result={'type':'tool-call','toolName':'shell'})),flush=True)
            break
        print(json.dumps(dict(method='session/update',params=dict(sessionId='s',update={}))),flush=True)
        print(json.dumps(dict(method='session/request_permission',id=12,params=dict(
            sessionId='x' if '${mode}'=='other-session' else 's',
            toolCall=dict(name='call_mcp_tool',args=dict(ServerName='opencode',ToolName='write',Arguments={}))
        ))),flush=True)
        break
    print(json.dumps(dict(id=request['id'],result=dict(sessionId='s'))),flush=True)
`,
      { mode: 0o700 },
    )
    const cancel = new AbortController()
    await assert.rejects(
      acp(
        AbortSignal.any([cancel.signal, AbortSignal.timeout(3000)]),
        (rpc, s) => rpc('session/prompt', { sessionId: s.sessionId }),
        {
          binary,
          tools: [{ type: 'function', name: 'write' }],
          update() {
            if (mode === 'aborted') cancel.abort()
          },
        },
      ),
    )
  })
}
