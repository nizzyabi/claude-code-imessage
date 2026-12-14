import { isMode, permitsMode, selectableModes, type Mode } from './config'
import type { SessionStore } from './store'
import { getRepoDiffStat, getRepoStatus, type Workspaces } from './workspaces'

const help = `/help — show commands
/status — show the current repo, mode and Git status
/repos — list configured workspaces
/repo <name> — switch workspace and start a fresh session
/diff — show staged and unstaged diff stats
/mode [plan|default|acceptEdits] — show or change the permission mode
/new or /reset — forget this chat’s Claude session
/stop — cancel Claude’s active run`

export function parseCommand(text: string): { name: string; argument: string } | undefined {
  const match = text.trim().match(/^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]+))?$/i)
  if (match) return { name: match[1].toLowerCase(), argument: match[2]?.trim() ?? '' }
}

export function conversationState(store: SessionStore, workspaces: Workspaces, id: string, ceiling: Mode) {
  const state = store.get(id)
  const repo = (state && workspaces.repos.get(state.repoName)) ?? workspaces.defaultRepo
  const sessionId = state?.repoName === repo.name ? state.sessionId : undefined
  const mode = state?.permissionMode && permitsMode(state.permissionMode, ceiling) ? state.permissionMode : ceiling
  return { repo, sessionId, mode }
}

export async function runCommand(
  command: NonNullable<ReturnType<typeof parseCommand>>,
  { id, store, workspaces, ceiling, stop }: {
    id: string; store: SessionStore; workspaces: Workspaces; ceiling: Mode; stop: () => boolean
  },
): Promise<string> {
  const { repo, sessionId, mode } = conversationState(store, workspaces, id, ceiling)
  const { name, argument } = command
  switch (name) {
    case 'help': return help
    case 'status': return `Workspace: ${repo.name}\nMode: ${mode}\n\n${await getRepoStatus(repo.cwd)}`
    case 'repos': return [...workspaces.repos.keys()].map(key => key === repo.name ? `${key} (active)` : key).join('\n')
    case 'diff': return await getRepoDiffStat(repo.cwd) || 'No staged or unstaged changes.'
    case 'repo':
      if (!workspaces.repos.has(argument)) return 'Choose a workspace from /repos: /repo <name>.'
      if (argument !== repo.name) await store.set(id, { repoName: argument, permissionMode: mode })
      return `Workspace: ${argument}`
    case 'mode':
      if (!argument) return `Mode: ${mode} (host limit: ${ceiling})`
      if (!isMode(argument) || !selectableModes.some(choice => choice === argument)) {
        return 'Choose /mode plan, /mode default or /mode acceptEdits.'
      }
      if (!permitsMode(argument, ceiling)) return `The host limits this chat to ${ceiling} or stricter.`
      await store.set(id, { repoName: repo.name, sessionId, permissionMode: argument })
      return `Mode: ${argument}`
    case 'new':
    case 'reset':
      await store.set(id, { repoName: repo.name, permissionMode: mode })
      return 'The next message starts a new Claude session in this workspace.'
    case 'stop': return stop() ? 'Stopping the active Claude run.' : 'There is no active Claude run.'
    default: return 'Unknown command. Text /help to see the list.'
  }
}
