import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationState, parseCommand, runCommand } from '../src/commands'
import { isAllowedSender, loadConfig } from '../src/config'
import { chunkText, formatText } from '../src/format'
import { openSessionStore } from '../src/store'
import { getRepoDiffStat, getRepoStatus, loadWorkspaces } from '../src/workspaces'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'cc-imessage-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

describe('configuration and sender authorization', () => {
  test('defaults and explicit environment options', () => {
    expect(loadConfig({}, dir)).toMatchObject({
      port: 3000, permissionMode: 'default', maxTurns: 15, workspaceDir: dir,
      sessionStorePath: join(dir, '.data/sessions.json'), allowAllSenders: false,
    })
    expect(loadConfig({
      PORT: '4321', CLAUDE_MAX_TURNS: '3', CLAUDE_PERMISSION_MODE: 'plan', CLAUDE_MODEL: 'sonnet',
      ALLOWED_REPOS: 'x=/one, /two', ANTHROPIC_API_KEY: 'fixture', WORKSPACE_DIR: 'project',
      SESSION_STORE_PATH: 'sessions.json', KEIKI_AGENT_ID: 'agent', KEIKI_SIGNING_SECRET: 'fixture-secret',
    }, dir)).toMatchObject({
      port: 4321, maxTurns: 3, permissionMode: 'plan', model: 'sonnet',
      allowedRepos: ['x=/one', '/two'], anthropicApiKey: 'fixture', workspaceDir: join(dir, 'project'),
      sessionStorePath: join(dir, 'sessions.json'), keikiAgentId: 'agent', keikiSigningSecret: 'fixture-secret',
    })
    expect(() => loadConfig({ PORT: '65536' })).toThrow('PORT')
    expect(() => loadConfig({ CLAUDE_MAX_TURNS: '0' })).toThrow('CLAUDE_MAX_TURNS')
    expect(() => loadConfig({ CLAUDE_PERMISSION_MODE: 'auto' })).toThrow('CLAUDE_PERMISSION_MODE')
    expect(() => loadConfig({ ALLOW_ALL_SENDERS: 'yes' })).toThrow('ALLOW_ALL_SENDERS')
  })

  test('denies by default; accepts a matching direct handle or an explicit opt-out', () => {
    const turn = { conversationId: 'ME@example.com', channel: { channel: 'sms' }, messages: [{ text: 'Hi' }] }
    expect(isAllowedSender(loadConfig({}), turn)).toBe(false)
    const restricted = loadConfig({ ALLOWED_SENDERS: ' +12025550101, me@EXAMPLE.COM ' })
    expect(isAllowedSender(restricted, turn)).toBe(true)
    const open = loadConfig({ ALLOW_ALL_SENDERS: 'true' })
    expect(isAllowedSender(open, turn)).toBe(true)
    expect(isAllowedSender(restricted, { ...turn, conversationId: 'imsg:chat:abc' })).toBe(false)
    expect(isAllowedSender(restricted, { ...turn, channel: { channel: 'slack' } })).toBe(false)
    expect(isAllowedSender(restricted, { ...turn, channel: { channel: 'sms', isDirect: false } })).toBe(false)
    expect(isAllowedSender(open, { ...turn, messages: [] })).toBe(false)
    expect(isAllowedSender(open, { ...turn, messages: [{ text: 'Hi', notice: { text: 'Hi' } }] })).toBe(false)
    expect(isAllowedSender(restricted, { ...turn, messages: [{ text: 'Hi', sender: { id: 'me@example.com' } }] })).toBe(false)
  })
})

function git(args: string[]) {
  const result = Bun.spawnSync(['git', ...args], { cwd: dir })
  if (result.exitCode !== 0) throw new Error(result.stderr.toString())
}

describe('workspaces and commands', () => {
  test('resolves names and rejects missing, duplicate or non-directory paths', async () => {
    const other = join(dir, 'other')
    await mkdir(other)
    expect(loadWorkspaces(loadConfig({}, dir)).defaultRepo.cwd).toBe(dir)
    const workspaces = loadWorkspaces(loadConfig({ WORKSPACE_DIR: other, ALLOWED_REPOS: `main=${dir},${other}` }, dir))
    expect([...workspaces.repos.keys()]).toEqual(['main', 'other'])
    expect(workspaces.defaultRepo.name).toBe('other')
    const file = join(dir, 'file')
    await writeFile(file, '')
    for (const entry of ['relative', join(dir, 'missing'), file, `a=${dir},a=${other}`]) {
      expect(() => loadWorkspaces(loadConfig({ ALLOWED_REPOS: entry }, dir))).toThrow()
    }
  })

  test('Git status and diff cover staged and unstaged changes and reject non-repos', async () => {
    await expect(getRepoStatus(dir)).rejects.toThrow()
    git(['init', '-b', 'fixture'])
    expect(await getRepoDiffStat(dir)).toBe('')
    const path = join(dir, 'notes.txt')
    await writeFile(path, 'first\n')
    git(['add', 'notes.txt'])
    await writeFile(path, 'first\nsecond\n')
    expect(await getRepoStatus(dir)).toMatch(/fixture[\s\S]+AM notes.txt/)
    expect(await getRepoDiffStat(dir)).toMatch(/Unstaged:[\s\S]+notes.txt[\s\S]+Staged:[\s\S]+notes.txt/)
  })

  test('session mode, workspace switching, and resets obey the host ceiling', async () => {
    git(['init', '-b', 'fixture'])
    const other = join(dir, 'other')
    await mkdir(other)
    const store = await openSessionStore(join(dir, 'sessions.json'))
    const workspaces = loadWorkspaces(loadConfig({ ALLOWED_REPOS: `main=${dir},${other}` }, dir))
    const id = 'chat'
    await store.set(id, { repoName: 'main', sessionId: 'session-1' })
    let stops = 0
    const context = { store, workspaces, id, ceiling: 'default' as const, stop: () => ++stops === 1 }
    const run = (str: string) => runCommand(parseCommand(str)!, context)
    expect(parseCommand('review /repo other')).toBeUndefined()
    expect(parseCommand(' /MODE plan ')).toEqual({ name: 'mode', argument: 'plan' })
    expect(await run('/help')).toMatch(/\/status[\s\S]+\/stop/)
    expect(await run('/status')).toContain('fixture')
    expect(await run('/diff')).not.toContain('Staged:')
    expect(await run('/repos')).toMatch(/main \(active\)[\s\S]+other/)
    expect(await run('/mode')).toContain('default')
    await run('/mode acceptEdits')
    await run('/mode bypassPermissions')
    expect(store.get(id)?.permissionMode).toBeUndefined()
    await run('/mode plan')
    expect(store.get(id)).toMatchObject({ sessionId: 'session-1', permissionMode: 'plan' })
    await run('/repo missing')
    expect(store.get(id)?.repoName).toBe('main')
    await run('/repo other')
    expect(store.get(id)).toMatchObject({ repoName: 'other', permissionMode: 'plan' })
    expect(store.get(id)?.sessionId).toBeUndefined()
    for (const reset of ['/new', '/reset']) {
      await store.set(id, { repoName: 'other', sessionId: 'old', permissionMode: 'plan' })
      await run(reset)
      expect(store.get(id)?.sessionId).toBeUndefined()
    }
    expect(await run('/stop')).not.toBe(await run('/stop'))
    expect(stops).toBe(2)
    expect(await run('/command-not-found')).toContain('/help')
    await store.set(id, { repoName: 'deleted', sessionId: 'old', permissionMode: 'acceptEdits' })
    expect(conversationState(store, workspaces, id, 'plan')).toMatchObject({
      repo: workspaces.defaultRepo, sessionId: undefined, mode: 'plan',
    })
  })
})

describe('session store', () => {
  test('persists concurrent updates; rejects malformed data', async () => {
    const path = join(dir, 'data', 'sessions.json')
    const store = await openSessionStore(path)
    expect(store.get('missing')).toBeUndefined()
    await Promise.all([
      store.set('one', { repoName: 'main', sessionId: 'one' }),
      store.set('two', { repoName: 'docs', permissionMode: 'plan' }),
    ])
    const reloaded = await openSessionStore(path)
    expect(reloaded.get('one')).toMatchObject({ repoName: 'main', sessionId: 'one', updatedAt: expect.any(String) })
    expect(reloaded.get('two')).toMatchObject({ repoName: 'docs', permissionMode: 'plan' })
    await writeFile(path, '{"one":{"repoName":null}}')
    await expect(openSessionStore(path)).rejects.toThrow()
  })
})

describe('iMessage formatting', () => {
  test('flattens presentation markup without changing fenced code', () => {
    expect(formatText('## **Summary**\n\n| File | Action |\n| --- | :---: |\n| index.ts | updated |\n\n```sh\n# keep comment\n```'))
      .toBe('Summary\n\nFile · Action\nindex.ts · updated\n\n# keep comment')
    expect(chunkText(' \n  ')).toEqual([])
  })

  test('prefers paragraph boundaries and truncates within four Unicode-safe bubbles', () => {
    const paragraph = 'w'.repeat(1000)
    expect(chunkText(`${paragraph}\n\n${paragraph}`)).toEqual([paragraph, paragraph])
    expect(chunkText('x'.repeat(1499) + '🙂 rest')[0]).toBe('x'.repeat(1499))
    const chunks = chunkText('🙂'.repeat(4000))
    expect(chunks).toHaveLength(4)
    expect(chunks.every(chunk => chunk.length <= 1500 && chunk.isWellFormed())).toBe(true)
    expect(chunks[3]).toContain('…')
  })
})
