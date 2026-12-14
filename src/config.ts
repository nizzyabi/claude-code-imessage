import { resolve } from 'node:path'
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import type { KeikiTurn } from '@onkeiki/channels'

export const selectableModes = ['plan', 'default', 'acceptEdits'] as const
export const permissionModes = [...selectableModes, 'bypassPermissions'] as const satisfies readonly PermissionMode[]
export type Mode = typeof permissionModes[number]

export function isMode(value: unknown): value is Mode {
  return permissionModes.some(mode => mode === value)
}

export function permitsMode(mode: Mode, ceiling: Mode): boolean {
  return permissionModes.indexOf(mode) <= permissionModes.indexOf(ceiling)
}

const list = (value?: string) => (value ?? '').split(',').map(item => item.trim()).filter(Boolean)

function integer(name: string, raw: string | undefined, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  const value = raw === undefined || raw === '' ? fallback : Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`)
  return value
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  const permissionMode = env.CLAUDE_PERMISSION_MODE || 'default'
  if (!isMode(permissionMode)) throw new Error('Invalid CLAUDE_PERMISSION_MODE')
  if (env.ALLOW_ALL_SENDERS && !['true', 'false'].includes(env.ALLOW_ALL_SENDERS)) {
    throw new Error('ALLOW_ALL_SENDERS must be true or false')
  }
  return {
    port: integer('PORT', env.PORT, 3000, 65535),
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    keikiSigningSecret: env.KEIKI_SIGNING_SECRET || undefined,
    keikiAgentId: env.KEIKI_AGENT_ID?.trim() || undefined,
    workspaceDir: resolve(cwd, env.WORKSPACE_DIR || '.'),
    allowedRepos: list(env.ALLOWED_REPOS),
    allowedSenders: new Set(list(env.ALLOWED_SENDERS).map(sender => sender.toLowerCase())),
    allowAllSenders: env.ALLOW_ALL_SENDERS === 'true',
    model: env.CLAUDE_MODEL || undefined,
    permissionMode,
    maxTurns: integer('CLAUDE_MAX_TURNS', env.CLAUDE_MAX_TURNS, 15),
    sessionStorePath: resolve(cwd, env.SESSION_STORE_PATH || '.data/sessions.json'),
  }
}

export type Config = ReturnType<typeof loadConfig>

const directHandle = /^(?:\+[1-9]\d{6,14}|[^\s@:/]+@[^\s@:/]+)$/

type InboundTurn = Pick<KeikiTurn, 'conversationId' | 'channel'> & {
  messages: (KeikiTurn['messages'][number] & { sender?: unknown; notice?: unknown })[]
}

export function isAllowedSender(config: Config, turn: InboundTurn): boolean {
  if (!turn.messages.length || turn.messages.some(message => message.notice !== undefined || message.silent)) return false
  if (config.allowAllSenders) return true
  if (!['sms', 'imessage'].includes(turn.channel.channel)) return false
  const handle = turn.conversationId.toLowerCase()
  // Keiki supplies message.sender on group iMessage turns, and uses imsg:chat: IDs for groups.
  if (!directHandle.test(handle) || turn.channel.isDirect === false || turn.messages.some(message => message.sender !== undefined)) return false
  return config.allowedSenders.has(handle)
}
