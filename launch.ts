import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, connect, type Socket } from 'node:net'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'
import { toolBridge } from './tools.ts'
import { digest } from './history.ts'

export function permitted(target: string) {
  return [
    'daily-cloudcode-pa.googleapis.com:443',
    'cloudcode-pa.googleapis.com:443',
    'oauth2.googleapis.com:443',
  ].includes(target)
}

// Only this per-process Unix socket crosses the network namespace boundary.
function proxy(clients: Set<Socket>) {
  return createServer((client) => {
    clients.add(client)
    client.once('close', () => clients.delete(client))
    client.on('error', () => client.destroy())
    client.setTimeout(120000, () => client.destroy())
    let head = ''
    function parse(buf: Buffer) {
      head += buf.toString('latin1')
      if (head.length > 8192) return client.destroy()
      if (!head.includes('\r\n\r\n')) return
      client.off('data', parse)
      const target = /^CONNECT (\S+) HTTP\/1\.[01]\r\n/.exec(head)?.[1]
      if (!target || !permitted(target)) return client.destroy()
      const remote = connect(443, target.split(':')[0], () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        client.pipe(remote).pipe(client)
      })
      remote.on('error', () => client.destroy())
      remote.on('close', () => client.destroy())
      client.on('close', () => remote.destroy())
    }
    client.on('data', parse)
  })
}

export function launchArgs(): string[] {
  const auth = '.gemini/antigravity-cli/antigravity-oauth-token'
  return [
    '--unshare-all',
    '--die-with-parent',
    '--new-session',
    '--clearenv',
    '--ro-bind',
    '/usr',
    '/usr',
    '--symlink',
    'usr/bin',
    '/bin',
    '--symlink',
    'usr/lib',
    '/lib',
    '--symlink',
    'usr/lib64',
    '/lib64',
    '--ro-bind',
    '/etc/ssl',
    '/etc/ssl',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--tmpfs',
    '/home',
    '--dir',
    '/home/agent',
    '--ro-bind',
    join(homedir(), auth),
    '/home/agent/' + auth,
    '--ro-bind',
    join(homedir(), '.local/bin/agy'),
    '/agy',
    '--tmpfs',
    '/work',
    '--remount-ro',
    '/work',
    '--chdir',
    '/work',
    '--setenv',
    'HOME',
    '/home/agent',
    '--setenv',
    'PATH',
    '/usr/bin',
  ]
}

type OpenOptions = {
  signal: AbortSignal
  binary?: string
  state?: string
  resume?: string
  tools?: any[]
  update?: (u: any) => void
  tool?: (part: any) => Promise<any>
}
export async function acp(
  signal: AbortSignal,
  run: (rpc: any, session: any) => Promise<any>,
  options: Omit<OpenOptions, 'signal'> = {},
) {
  const c = await openAcp({ ...options, signal })
  try {
    return await run(c.rpc, c.session)
  } finally {
    await c.close()
  }
}
export async function openAcp({
  signal,
  binary = '/usr/bin/bwrap',
  state,
  resume,
  update = () => {},
  tools = [],
  tool,
}: OpenOptions) {
  signal.throwIfAborted()
  const dir = mkdtempSync('/tmp/opencode/agy-')
  const clients = new Set<Socket>()
  const server = proxy(clients)
  let closed = false
  let child, stop: (() => void) | undefined
  let mcp: ReturnType<typeof createServer> | undefined
  let expected: any
  let closing: Promise<void> | undefined
  async function cleanup() {
    closed = true
    if (stop) signal.removeEventListener('abort', stop)
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit').catch(() => {})
      child.kill('SIGKILL')
      await done
    }
    server.close()
    mcp?.close()
    for (const client of clients) client.destroy()
    rmSync(dir, { recursive: true, force: true })
  }
  const close = () => (closing ??= cleanup())
  try {
    await once(server.listen(join(dir, 'net')), 'listening')
    let sessionID = ''
    const bind = toolBridge(dir, tools, signal)
    if (tool) {
      mcp = createServer((socket) => {
        clients.add(socket)
        socket.on('close', () => clients.delete(socket))
        socket.on('error', () => socket.destroy())
        const lines = createInterface({ input: socket })
        lines.once('line', async (line) => {
          try {
            const p = JSON.parse(line)
            const part = expected?.part
            if (!part || part.toolName !== p.name || expected.args !== digest(p.arguments ?? {}))
              throw Error('MCP mismatch')
            expected = { delivering: true }
            let sent = false
            socket.on('close', () => {
              if (!sent) void close()
            })
            const response = await tool(part)
            socket.setTimeout(5000, () => socket.destroy())
            lines.once('line', (ack) => {
              if (ack !== 'ack') {
                void close()
                return
              }
              sent = true
              expected = undefined
              socket.end()
            })
            socket.write(JSON.stringify(response) + '\n')
          } catch {
            socket.destroy()
            void close()
          }
        })
      })
      await once(mcp.listen(join(dir, 'tool')), 'listening')
    }
    let bridge: ReturnType<typeof bind> | undefined
    const mcpServers = tools.length
      ? [{ name: 'opencode', command: '/usr/bin/python3', args: ['-I', '/inside.py', 'mcp'], env: [] }]
      : []
    const args = [
      ...launchArgs(),
      ...(state
        ? ['conversations', 'media_cas'].flatMap((name) => {
            const path = join(state, name)
            mkdirSync(path, { recursive: true, mode: 0o700 })
            return ['--bind', path, `/home/agent/.gemini/antigravity-cli/${name}`]
          })
        : []),
      '--ro-bind',
      dir,
      '/bridge',
      '--ro-bind',
      fileURLToPath(new URL('./inside.py', import.meta.url)),
      '/inside.py',
      '/usr/bin/python3',
      '-I',
      '/inside.py',
    ]
    signal.throwIfAborted()
    child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const proc = child
    proc.stdin.on('error', () => {})
    proc.stderr.resume()
    const ended = new Promise<never>((_, reject) => {
      proc.on('error', reject)
      proc.on('exit', (code) => {
        closed = true
        reject(new Error(`agy exited (${code})`))
      })
    })
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
    const send = (msg: any) => proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    stop = () => {
      if (sessionID) send({ method: 'session/cancel', params: { sessionId: sessionID } })
      void close()
    }
    signal.addEventListener('abort', stop, { once: true })
    let id = 0
    async function request(method: string, params: any) {
      signal.throwIfAborted()
      if (closed) throw new Error('ACP closed')
      send({ id: ++id, method, params })
      for (;;) {
        const line = await lines.next()
        signal.throwIfAborted()
        if (closed || line.done) throw new Error('ACP EOF')
        const msg = JSON.parse(line.value)
        if (msg.method === 'session/update') {
          if (sessionID && msg.params.sessionId === sessionID) update(msg.params.update)
          continue
        }
        if (msg.method && msg.id != null) {
          if (msg.method === 'session/request_permission') {
            // Only a verified request to the isolated relay may proceed.
            const part = method === 'session/prompt' && bridge?.(msg.params)
            if (tool && part) {
              if (expected) throw Error('Concurrent MCP request')
              const option = msg.params.options?.find((o: any) => o.kind === 'allow_once')
              if (!option) throw Error('Missing allow_once')
              expected = { part, args: digest(msg.params.toolCall.args.Arguments ?? {}) }
              bridge = bind(sessionID)
              send({ id: msg.id, result: { outcome: { outcome: 'selected', optionId: option.optionId } } })
              continue
            }
            send({ id: msg.id, result: { outcome: { outcome: 'cancelled' } } })
            if (part) return part
            continue
          }
          send({ id: msg.id, error: { code: -32601, message: 'Client operation denied' } })
          continue
        }
        if (msg.id !== id) continue
        if (msg.error) throw new Error(`${method}: ${msg.error.message}`)
        if (method === 'session/prompt') {
          if (expected) throw Error('Missing MCP delivery acknowledgement')
          if (typeof msg.result?.stopReason !== 'string' || msg.result.type !== undefined)
            throw new Error('Invalid ACP prompt result')
          return { stopReason: msg.result.stopReason, usage: msg.result.usage }
        }
        return msg.result
      }
    }
    ended.catch(close)
    const rpc = (method: string, params: object) => Promise.race([ended, request(method, params)])
    await rpc('initialize', { protocolVersion: 1, clientCapabilities: {} })
    const session = await rpc(resume ? 'session/resume' : 'session/new', {
      cwd: '/work',
      mcpServers,
      sessionId: resume,
    })
    sessionID = session.sessionId ?? resume
    if (!sessionID || typeof sessionID !== 'string' || (resume && resume !== sessionID))
      throw Error('Invalid ACP session ID')
    bridge = bind(sessionID)
    return { pid: proc.pid, sessionId: sessionID, session, rpc, close }
  } catch (e) {
    await close()
    throw e
  }
}

export function listModels(signal: AbortSignal, binary?: string): Promise<string[]> {
  return acp(signal, async (_, session) => session.models.availableModels.map((m: any) => m.modelId), {
    binary,
  })
}
