import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import type { Config } from './config'

export type Workspace = { name: string; cwd: string }
export type Workspaces = { defaultRepo: Workspace; repos: ReadonlyMap<string, Workspace> }

export function loadWorkspaces(config: Pick<Config, 'workspaceDir' | 'allowedRepos'>): Workspaces {
  const repos = new Map<string, Workspace>()
  const entries = config.allowedRepos.length ? config.allowedRepos : [`workspace=${config.workspaceDir}`]
  for (const entry of entries) {
    const separator = isAbsolute(entry) ? -1 : entry.indexOf('=')
    const path = separator < 0 ? entry : entry.slice(separator + 1).trim()
    const name = separator < 0 ? basename(path) : entry.slice(0, separator).trim()
    if (!isAbsolute(path) || !/^[a-zA-Z0-9_.-]+$/.test(name) || name === '.' || name === '..' || repos.has(name)) {
      throw new Error(`Invalid or duplicate workspace: ${entry}`)
    }
    const cwd = realpathSync(path)
    if (!statSync(cwd).isDirectory()) throw new Error(`Workspace is not a directory: ${path}`)
    repos.set(name, { name, cwd })
  }
  const defaultRepo = [...repos.values()].find(repo => repo.cwd === config.workspaceDir) ?? repos.values().next().value
  if (!defaultRepo) throw new Error('No workspace configured')
  return { defaultRepo, repos }
}

async function git(cwd: string, args: string[]): Promise<string> {
  const child = Bun.spawn(['git', '--no-pager', '-c', 'core.fsmonitor=false', ...args], {
    cwd, stdout: 'pipe', stderr: 'ignore', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  })
  const [output, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  if (code !== 0) throw new Error('Git could not read this workspace.')
  return output.trimEnd()
}

export function getRepoStatus(cwd: string): Promise<string> {
  return git(cwd, ['status', '--short', '--branch'])
}

export async function getRepoDiffStat(cwd: string): Promise<string> {
  const [unstaged, staged] = await Promise.all([
    git(cwd, ['diff', '--stat', '--no-ext-diff', '--no-textconv']),
    git(cwd, ['diff', '--cached', '--stat', '--no-ext-diff', '--no-textconv']),
  ])
  return [unstaged && `Unstaged:\n${unstaged.trim()}`, staged && `Staged:\n${staged.trim()}`].filter(Boolean).join('\n\n')
}
