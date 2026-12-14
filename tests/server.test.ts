import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createHmac, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { KeikiTurn } from '@onkeiki/channels'
import type { ClaudeInput, ClaudeRunner } from '../src/claude'
import { loadConfig } from '../src/config'
import { createApp } from '../src/server'
import { openSessionStore } from '../src/store'
import { loadWorkspaces } from '../src/workspaces'

const secret = 'local-test-signing-secret'
const token = 'local-test-turn-token'
const contact = '+12025550101'
type Body = Record<string, unknown>
type ApiCall = { id: string; path: string; body: Body; authorization: string | null }
let api: ReturnType<typeof Bun.serve>
let dir: string
let calls: ApiCall[]
let failSend: boolean
let publicKey: KeyObject

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cc-imessage-web-'))
  calls = []
  failSend = false
  api = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(req) {
      const [, id, path] = new URL(req.url).pathname.split('/')
      if (id === 'keys') {
        return Response.json({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test-key' }] })
      }
      calls.push({ id, path, body: await req.json() as Body, authorization: req.headers.get('Authorization') })
      return path === 'messages' && failSend
        ? Response.json({ error: 'delivery_failed' }, { status: 502 })
        : Response.json({ ok: true })
    },
  })
})
afterEach(async () => {
  await api.stop(true)
  await rm(dir, { recursive: true, force: true })
})

async function fixture(runClaude: ClaudeRunner, env: NodeJS.ProcessEnv = {}) {
  const config = loadConfig({ ALLOWED_SENDERS: contact, KEIKI_SIGNING_SECRET: secret, KEIKI_AGENT_ID: 'agent-1', ...env }, dir)
  const store = await openSessionStore(config.sessionStorePath)
  const app = createApp({ config, store, runClaude, workspaces: loadWorkspaces(config) })
  return { store, app }
}

function fixtureTurn(id: string, overrides: Partial<KeikiTurn> = {}): KeikiTurn {
  return {
    type: 'keiki.turn', version: 1, turnId: id, conversationId: contact, agentId: 'agent-1', channel: { channel: 'sms' },
    heldBack: false, silent: false, quietLoop: false,
    messages: [{ text: 'Check src' }], history: [], instructions: '', context: {},
    keiki: { apiBase: api.url.href, turnUrl: new URL(id, api.url).href, mcpUrl: api.url.href },
    deadline: new Date(Date.now() + 300_000).toISOString(), ...overrides,
  }
}

function request(payload: Body, mode: 'hmac' | 'invalid' | 'unsigned' = 'hmac') {
  const raw = JSON.stringify(payload)
  const t = Math.floor(Date.now() / 1000)
  const s = createHmac('sha256', mode === 'invalid' ? 'bad secret' : secret).update(`${t}.${raw}`).digest('hex')
  return new Request('http://localhost/keiki/turn', {
    method: 'POST', body: raw,
    headers: {
      'Content-Type': 'application/json', 'Keiki-Turn-Token': token,
      ...(typeof payload.turnId === 'string' ? { 'Keiki-Turn-Id': payload.turnId } : {}),
      ...(mode !== 'unsigned' ? { 'Keiki-Signature': `t=${t},v1=${s}` } : {}),
    },
  })
}

async function until(predicate: () => boolean) {
  const expires = Date.now() + 2000
  while (!predicate()) {
    if (Date.now() >= expires) throw new Error('Timed out waiting for asynchronous dispatch')
    await Bun.sleep(5)
  }
}

async function completed(id: string) {
  await until(() => calls.some(call => call.id === id && call.path === 'complete'))
  return calls.filter(call => call.id === id)
}

describe('HTTP dispatch', () => {
  test('accepts a signed playground sender only with the all-senders opt-out', async () => {
    const playground = fixtureTurn('playground', {
      conversationId: 'playground:mcp:test', channel: { channel: 'synthetic' }, messages: [{ text: '/help' }],
    })
    const runner = async () => { throw new Error('A local command must not invoke Claude') }
    const restricted = await fixture(runner, { ALLOW_ALL_SENDERS: 'false' })
    expect((await restricted.app.request(request(playground))).status).toBe(403)
    const open = await fixture(runner, { ALLOW_ALL_SENDERS: 'true' })
    expect((await open.app.request(request(playground, 'unsigned'))).status).toBe(401)
    expect((await open.app.request(request(playground))).status).toBe(202)
    expect((await completed('playground'))[0].body.text).toContain('/repos')
  })

  test('accepts immediately, sends multiple authenticated bubbles, resumes and deduplicates', async () => {
    const pending = Promise.withResolvers<void>()
    const inputs: ClaudeInput[] = []
    const { app, store } = await fixture(async input => {
      inputs.push(input)
      await pending.promise
      return { text: 'a'.repeat(2000), sessionId: 'sdk-session' }
    })
    expect((await app.request('/health')).status).toBe(200)
    expect((await app.request(request(fixtureTurn('initial')))).status).toBe(202)
    expect((await app.request(request(fixtureTurn('initial')))).status).toBe(202)
    expect(calls).toHaveLength(0)
    pending.resolve()
    const result = await completed('initial')
    expect(result.map(call => call.path)).toEqual(['messages', 'messages', 'complete'])
    expect(result.every(call => call.authorization === `Bearer ${token}`)).toBe(true)
    expect(result.slice(0, 2).map(call => call.body.idempotencyKey)).toEqual(['initial:reply:0', 'initial:reply:1'])
    expect(result.at(-1)?.body).toEqual({ status: 'completed' })
    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ cwd: dir, prompt: 'Check src', permissionMode: 'default' })
    expect(store.get(contact)?.sessionId).toBe('sdk-session')
    expect((await app.request(request(fixtureTurn('follow-up')))).status).toBe(202)
    await completed('follow-up')
    expect(inputs[1].sessionId).toBe('sdk-session')
  })

  test('authenticates against Ed25519 keys without a signing secret', async () => {
    const keys = generateKeyPairSync('ed25519')
    publicKey = keys.publicKey
    const old = process.env.KEIKI_TURN_KEYS_URL
    process.env.KEIKI_TURN_KEYS_URL = new URL('keys', api.url).href
    try {
      const { app } = await fixture(async () => ({ text: 'Ed25519' }), { KEIKI_SIGNING_SECRET: undefined })
      const raw = JSON.stringify(fixtureTurn('ed'))
      const t = Math.floor(Date.now() / 1000)
      const signature = sign(null, Buffer.from(`${t}.${token}.${raw}`), keys.privateKey).toString('base64url')
      const headers = {
        'Content-Type': 'application/json',
        'Keiki-Signature-Ed25519': `t=${t},kid=test-key,v1=${signature}`, 'Keiki-Turn-Id': 'ed',
      }
      expect((await app.request('/keiki/turn', {
        method: 'POST', body: raw, headers: { ...headers, 'Keiki-Turn-Token': 'swapped' },
      })).status).toBe(401)
      expect((await app.request('/keiki/turn', {
        method: 'POST', body: raw, headers: { ...headers, 'Keiki-Turn-Token': token },
      })).status).toBe(202)
      expect((await completed('ed'))[0].body.text).toBe('Ed25519')
    } finally {
      if (old === undefined) delete process.env.KEIKI_TURN_KEYS_URL
      else process.env.KEIKI_TURN_KEYS_URL = old
    }
  })

  test('accepts webhook tests, short-circuits silent turns and local commands, rejects unauthorized turns', async () => {
    let runs = 0
    const { app } = await fixture(async () => { runs++; return { text: 'unused' } })
    expect((await app.request(request(fixtureTurn('bad'), 'invalid'))).status).toBe(401)
    expect((await app.request(request(fixtureTurn('unsigned'), 'unsigned'))).status).toBe(401)
    expect((await app.request(request(fixtureTurn('denied', { conversationId: '+12025550199' })))).status).toBe(403)
    expect((await app.request(request(fixtureTurn('other', { agentId: 'wrong' })))).status).toBe(403)
    expect((await app.request(request(fixtureTurn('expired', { deadline: '2000-01-01' })))).status).toBe(400)
    expect((await app.request(request({
      type: 'keiki.webhook.test', version: 1, eventId: 'check', agentId: 'agent-1', test: true,
    }))).status).toBe(200)
    expect((await app.request(request(fixtureTurn('silent', { silent: true, messages: [] })))).status).toBe(202)
    expect((await completed('silent')).map(call => call.path)).toEqual(['complete'])
    expect((await app.request(request(fixtureTurn('help', { messages: [{ text: '/help' }] })))).status).toBe(202)
    expect((await completed('help'))[0].body.text).toContain('/repos')
    expect(runs).toBe(0)
  })

  test('cancels only the matching in-flight turn by signed event or /stop', async () => {
    const inputs: ClaudeInput[] = []
    const { app } = await fixture(input => new Promise((_resolve, reject) => {
      inputs.push(input)
      input.abortController.signal.addEventListener('abort', () => reject(new Error('abort')), { once: true })
    }))
    const cancel = (turnId: string) => request({
      type: 'keiki.turn.cancelled', turnId, agentId: 'agent-1', conversationId: contact,
    })
    expect((await app.request(request(fixtureTurn('live')))).status).toBe(202)
    await until(() => inputs.length === 1)
    expect((await app.request(cancel('unrelated'))).status).toBe(200)
    expect(inputs[0].abortController.signal.aborted).toBe(false)
    expect((await app.request(cancel('live'))).status).toBe(200)
    expect((await completed('live')).map(call => call.body)).toEqual([{ status: 'failed', error: 'run_cancelled' }])
    expect((await app.request(request(fixtureTurn('second')))).status).toBe(202)
    await until(() => inputs.length === 2)
    expect((await app.request(request(fixtureTurn('stop', { messages: [{ text: '/stop' }] })))).status).toBe(202)
    expect((await completed('second'))[0].body.status).toBe('failed')
    expect((await completed('stop')).at(-1)?.body.status).toBe('completed')
  })

  test('handles empty Claude output, run errors, and failed delivery', async () => {
    const { app } = await fixture(async input => {
      if (input.prompt === 'throw') throw new Error('private failure detail')
      return { text: '' }
    })
    expect((await app.request(request(fixtureTurn('empty')))).status).toBe(202)
    expect((await completed('empty'))[0].body.text).toMatch(/\S/)
    expect((await app.request(request(fixtureTurn('error', { messages: [{ text: 'throw' }] })))).status).toBe(202)
    expect((await completed('error')).map(call => call.body)).toEqual([{ status: 'failed', error: 'workspace_or_claude_error' }])
    failSend = true
    expect((await app.request(request(fixtureTurn('delivery')))).status).toBe(202)
    expect((await completed('delivery')).at(-1)?.body).toMatchObject({ status: 'failed', error: expect.stringMatching(/^message_delivery_failed:/) })
  })
})
