import {
  closeSync,
  fstatSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { digest } from './history.ts'

export type SessionKey = { server: string; project: string; directory: string; chat: string; account: string }
export type Checkpoint = { id: string; compat: string; prefix: string[]; dirty: boolean }
export const stateRoot = join(
  process.env.XDG_STATE_HOME || join(homedir(), '.local/state'),
  'opencode/agy-bridge',
)
const hash = /^[a-f0-9]{64}$/
function directory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const s = lstatSync(path)
  if (!s.isDirectory() || s.uid !== process.getuid!() || s.mode & 0o077) throw Error('Unsafe ACP directory')
}
// flock belongs to the shared open file description, not the helper process.
function lock(path: string) {
  const fd = openSync(path, constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const result = spawnSync('/usr/bin/flock', ['-n', '0'], { stdio: [fd, 'ignore', 'ignore'] })
  if (result.status !== 0) {
    closeSync(fd)
    throw Error('ACP state busy or flock unavailable')
  }
  let held = true
  function release() {
    if (held) closeSync(fd)
    held = false
  }
  function verify() {
    const actual = lstatSync(path, { bigint: true })
    const locked = fstatSync(fd, { bigint: true })
    if (!held || actual.ino !== locked.ino || actual.dev !== locked.dev) throw Error('ACP directory changed')
  }
  try {
    verify()
  } catch (e) {
    release()
    throw e
  }
  return Object.assign(release, { verify })
}
export function sweep(root = stateRoot, chat?: string) {
  directory(root)
  for (const name of readdirSync(root)) {
    if (!hash.test(name)) continue
    const path = join(root, name)
    let release
    try {
      if (!chat && Date.now() - lstatSync(path).mtimeMs < 30 * 86400000) continue
      release = lock(path)
      if (
        chat
          ? JSON.parse(readFileSync(join(path, 'record'), 'utf8')).chat === digest(chat)
          : Date.now() - lstatSync(path).mtimeMs >= 30 * 86400000
      )
        rmSync(path, { recursive: true, force: true })
    } catch {
      /* Busy or already removed. */
    } finally {
      release?.()
    }
  }
}
export async function acquire(key: SessionKey, root = stateRoot) {
  directory(root)
  const path = join(root, digest(key))
  directory(path)
  const release = lock(path)
  const file = join(path, 'record')
  return {
    path,
    release,
    read(): Checkpoint | null {
      try {
        release.verify()
        const c = JSON.parse(readFileSync(file, 'utf8'))
        return c.version === 1 &&
          c.chat === digest(key.chat) &&
          c.dirty === false &&
          typeof c.id === 'string' &&
          /^[\w-]+$/.test(c.id) &&
          hash.test(c.compat) &&
          Array.isArray(c.prefix) &&
          c.prefix.length &&
          c.prefix.every((s: string) => hash.test(s))
          ? c
          : null
      } catch {
        return null
      }
    },
    save({ id, compat, prefix, dirty }: Checkpoint) {
      release.verify()
      const tmp = join(path, randomUUID())
      writeFileSync(
        tmp,
        JSON.stringify({ version: 1, chat: digest(key.chat), id, compat, prefix, dirty, time: Date.now() }),
        { mode: 0o600, flag: 'wx', flush: true },
      )
      renameSync(tmp, file)
    },
  }
}
export type Lease = Awaited<ReturnType<typeof acquire>>
