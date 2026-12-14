import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import {
  createTurnClient, keikiMessagesPrompt, KeikiSignatureError, KeikiTurnKeysUnavailableError, verifyKeikiDispatch,
  type KeikiTurn, type TurnClientOptions,
} from '@onkeiki/channels'
import type { ClaudeRunner } from './claude'
import { conversationState, parseCommand, runCommand } from './commands'
import { isAllowedSender, type Config } from './config'
import { chunkText } from './format'
import type { SessionStore } from './store'
import type { Workspaces } from './workspaces'

type Active = { turnId: string; agentId: string; abort: AbortController; runningClaude: boolean }

export function createApp({ config, store, workspaces, runClaude, turnFetch }: {
  config: Config; store: SessionStore; workspaces: Workspaces; runClaude: ClaudeRunner; turnFetch?: TurnClientOptions['fetch']
}) {
  const app = new Hono()
  const active = new Map<string, Active>()
  const accepted = new Set<string>()

  app.get('/health', c => c.json({ ok: true }))
  app.post('/keiki/turn', bodyLimit({ maxSize: 4 * 1024 * 1024 }), async c => {
    let dispatch: Awaited<ReturnType<typeof verifyKeikiDispatch>>
    try {
      dispatch = await verifyKeikiDispatch(
        { rawBody: await c.req.text(), headers: c.req.raw.headers },
        { signingSecret: config.keikiSigningSecret, turnKeys: {} },
      )
    } catch (error) {
      if (error instanceof KeikiSignatureError) return c.body(null, error.code === 'malformed_payload' ? 400 : 401)
      if (error instanceof KeikiTurnKeysUnavailableError) return c.body(null, 503)
      return c.body(null, 401)
    }
    if (dispatch.kind === 'webhook_test') return c.body(null, 200)
    if (dispatch.kind === 'cancelled') {
      const { agentId, conversationId, turnId } = dispatch.cancelled
      if (config.keikiAgentId && agentId !== config.keikiAgentId) return c.body(null, 403)
      const job = active.get(conversationId.toLowerCase())
      if (job?.turnId === turnId && job.agentId === agentId) job.abort.abort()
      return c.body(null, 200)
    }
    if (dispatch.kind !== 'turn') return c.body(null, 202)

    const { turn, turnToken } = dispatch
    if (config.keikiAgentId && turn.agentId !== config.keikiAgentId) return c.body(null, 403)
    if (!turn.silent && !isAllowedSender(config, turn)) return c.body(null, 403)
    const deadline = Date.parse(turn.deadline)
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return c.body(null, 400)
    if (accepted.has(turn.turnId)) return c.body(null, 202)
    accepted.add(turn.turnId)
    setTimeout(() => accepted.delete(turn.turnId), Math.min(deadline - Date.now() + 300_000, 900_000)).unref()

    const id = turn.conversationId.toLowerCase()
    const command = !turn.silent && turn.messages.length === 1 ? parseCommand(turn.messages[0].text) : undefined
    const current = active.get(id)
    const own = !turn.silent && !current
      ? { turnId: turn.turnId, agentId: turn.agentId, abort: new AbortController(), runningClaude: !command }
      : undefined
    if (own) active.set(id, own)

    setTimeout(() => {
      void respond(turn, turnToken, id, command, current, own).catch(() => {
        console.error('Could not settle a Keiki turn.')
      })
    }, 0)
    return c.body(null, 202)
  })

  async function respond(
    turn: KeikiTurn, turnToken: string, id: string, command: ReturnType<typeof parseCommand>,
    current: Active | undefined, own: Active | undefined,
  ): Promise<void> {
    const client = createTurnClient({ turnUrl: turn.keiki.turnUrl, turnToken, fetch: turnFetch })
    const abort = own?.abort
    const timeout = abort && setTimeout(() => abort.abort(), Math.max(0, Math.min(Date.parse(turn.deadline) - Date.now(), 600_000)))
    let outcome: Parameters<typeof client.complete>[0] = { status: 'completed' }
    try {
      if (!turn.silent) {
        abort?.signal.throwIfAborted()
        let text: string
        if (current && command?.name !== 'stop') {
          text = 'There is already a turn in this chat. Try again after it finishes, or text /stop.'
        } else if (command) {
          text = await runCommand(command, { id, store, workspaces, ceiling: config.permissionMode, stop: () => {
            if (!current?.runningClaude || current.agentId !== turn.agentId || current.abort.signal.aborted) return false
            current.abort.abort()
            return true
          } })
        } else if (own) {
          const { repo, sessionId, mode } = conversationState(store, workspaces, id, config.permissionMode)
          const result = await runClaude({
            prompt: keikiMessagesPrompt(turn.messages), cwd: repo.cwd, sessionId, permissionMode: mode,
            abortController: own.abort,
          })
          own.abort.signal.throwIfAborted()
          await store.set(id, { repoName: repo.name, sessionId: result.sessionId ?? sessionId, permissionMode: mode })
          text = result.text
        } else {
          throw new Error('Missing active turn.')
        }
        const chunks = chunkText(text)
        if (!chunks.length) chunks.push('Claude returned no text. Try a more specific request.')
        for (const [index, chunk] of chunks.entries()) {
          abort?.signal.throwIfAborted()
          const delivered = await client.message(chunk, { idempotencyKey: `${turn.turnId}:reply:${index}` })
          if (!delivered.ok) {
            outcome = { status: 'failed', error: `message_delivery_failed:${delivered.code}` }
            break
          }
        }
      }
    } catch {
      outcome = { status: 'failed', error: abort?.signal.aborted ? 'run_cancelled' : 'workspace_or_claude_error' }
    } finally {
      clearTimeout(timeout)
      if (own && active.get(id) === own) active.delete(id)
    }
    const result = await client.complete(outcome)
    if (!result.ok && result.code !== 'turn_closed') console.error('Keiki did not accept the turn completion:', result.code)
  }
  return app
}
