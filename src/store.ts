import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { isMode, type Mode } from './config'

export type Session = { sessionId?: string; repoName: string; permissionMode?: Mode; updatedAt: string }

function isSession(value: unknown): value is Session {
  return !!value && typeof value === 'object' && 'repoName' in value && typeof value.repoName === 'string'
    && 'updatedAt' in value && typeof value.updatedAt === 'string'
    && (!('sessionId' in value) || typeof value.sessionId === 'string')
    && (!('permissionMode' in value) || isMode(value.permissionMode))
}

export async function openSessionStore(path: string) {
  let sessions = new Map<string, Session>()
  try {
    const data: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid session store')
    for (const [id, value] of Object.entries(data)) {
      if (!isSession(value)) throw new Error('Invalid stored session')
      sessions.set(id, value)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  let pending = Promise.resolve()
  return {
    get(id: string) {
      const value = sessions.get(id)
      return value && { ...value }
    },
    set(id: string, value: Omit<Session, 'updatedAt'>) {
      const write = pending.then(async () => {
        const next = new Map(sessions).set(id, { ...value, updatedAt: new Date().toISOString() })
        const temp = `${path}.${randomUUID()}.tmp`
        await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        try {
          await writeFile(temp, JSON.stringify(Object.fromEntries(next), null, 2) + '\n', { mode: 0o600, flag: 'wx' })
          await rename(temp, path)
        } catch (error) {
          await unlink(temp).catch(() => {})
          throw error
        }
        sessions = next
      })
      pending = write.catch(() => {})
      return write
    },
  }
}

export type SessionStore = Awaited<ReturnType<typeof openSessionStore>>
