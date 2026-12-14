import { createClaudeRunner } from './claude'
import { loadConfig } from './config'
import { createApp } from './server'
import { openSessionStore } from './store'
import { loadWorkspaces } from './workspaces'

const config = loadConfig()
const app = createApp({
  config, store: await openSessionStore(config.sessionStorePath),
  workspaces: loadWorkspaces(config), runClaude: createClaudeRunner(config),
})
const server = Bun.serve({ port: config.port, hostname: '127.0.0.1', fetch: app.fetch })
console.log(`Listening on ${server.url}`)
