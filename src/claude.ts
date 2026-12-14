import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Config, Mode } from './config'
import { phonePrompt } from './prompt'

export type ClaudeInput = {
  prompt: string
  cwd: string
  sessionId?: string
  permissionMode: Mode
  abortController: AbortController
}
export type ClaudeRunner = (input: ClaudeInput) => Promise<{ text: string; sessionId?: string }>

async function* userMessage(prompt: string): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null, client_composed: true }
}

export function createClaudeRunner(config: Config): ClaudeRunner {
  const env = Object.fromEntries([
    'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP', 'LANG',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'CLAUDE_CONFIG_DIR',
    'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  ].map(key => [key, process.env[key]]))
  if (config.anthropicApiKey) env.ANTHROPIC_API_KEY = config.anthropicApiKey

  return async ({ prompt, cwd, sessionId, permissionMode, abortController }) => {
    const run = query({
      prompt: userMessage(prompt),
      options: {
        cwd,
        resume: sessionId,
        model: config.model,
        maxTurns: config.maxTurns,
        abortController,
        permissionMode,
        allowDangerouslySkipPermissions: permissionMode === 'bypassPermissions',
        systemPrompt: { type: 'preset', preset: 'claude_code', append: phonePrompt },
        settingSources: [],
        tools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
        canUseTool: async () => ({ behavior: 'deny', message: 'This action needs local approval, which is not available over iMessage.' }),
        env,
      },
    })
    try {
      for await (const event of run) {
        if (event.type !== 'result') continue
        if (event.subtype !== 'success' || event.is_error) throw new Error('Claude Code did not finish successfully.')
        return { text: event.result, sessionId: event.session_id }
      }
      throw new Error('Claude Code returned no result.')
    } finally {
      run.close()
    }
  }
}
