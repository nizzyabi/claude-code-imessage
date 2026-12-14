# Claude Code over iMessage

Text Claude Code from your phone to check a Git workspace, plan a change, or continue a coding session. Claude, Git, and session storage run on your own machine. Keiki provides the iMessage line and relays messages; it doesn't run Claude or access your checkout directly.

## Quickstart

You need Bun, Git, Node.js for `npx`, [cloudflared](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/), a Keiki account, and Anthropic access. Use an Anthropic API key, or log in with Claude Code as the OS user running the starter.

```sh
git clone https://github.com/nizzyabi/claude-code-imessage
cd claude-code-imessage
bun install --frozen-lockfile
cp .env.example .env
```

1. Set `WORKSPACE_DIR` to a separate, trusted checkout and add your own number in E.164 format (for example, `+12025550101`) or your iMessage email to `ALLOWED_SENDERS`. Set `ANTHROPIC_API_KEY` if you are not using Claude Code login.
2. Run `bun run start`. In another terminal run `cloudflared tunnel --url http://127.0.0.1:3000` and copy its HTTPS URL.
3. From the starter directory, register that URL with Keiki. The full URL must end in `/keiki/turn`:

   ```sh
   npx @onkeiki/cli init --dispatch-url https://YOUR-URL.trycloudflare.com/keiki/turn --framework ai-sdk --target hono --skip-install
   ```

   Follow the CLI prompts to select or create an external-harness agent. The framework flags select the CLI's Hono setup. Remove the generated `src/keiki.ts` and skip the CLI's route-mount instructions; this starter already handles dispatch. If configuring it [manually](https://onkeiki.com/docs/external-harness#configure-an-agent), choose Push mode and use the same URL. Set `KEIKI_AGENT_ID` to that agent's ID. If the CLI or dashboard generated a signing secret, set `KEIKI_SIGNING_SECRET` to match. Restart the starter after changing `.env`.
4. [Attach an iMessage line](https://onkeiki.com/docs/channels#imessage-lines) to the agent. From your allowed sender, text `/status`, then ask “Which files cover authentication, and what would you test before changing them?”

A quick tunnel is for development; it changes URLs when restarted. For an always-on deployment, run one starter process on a dedicated host/user behind a stable HTTPS tunnel. Keep its Claude home and `SESSION_STORE_PATH` on persistent storage.

## Text commands

| Command | What it does |
| --- | --- |
| `/help` | List the commands. |
| `/status` | Show the workspace, permission mode and Git status. |
| `/repos` | List configured workspace names. |
| `/repo <name>` | Switch workspaces and start a fresh Claude session. |
| `/diff` | Show staged and unstaged diff stats. |
| `/mode` | Show the active mode and the host limit. |
| `/mode plan\|default\|acceptEdits` | Change mode up to the host limit. |
| `/new` or `/reset` | Forget the chat's Claude session. Does not undo edits or delete local transcripts. |
| `/stop` | Cancel a running query if Keiki dispatches this command while the query is active. |

Other single-slash commands are handled locally and do not reach Claude. Plain text goes to Claude. Each reply is limited to four bubbles; ask a focused follow-up if output was cut short.

## Configuration and safety

- **Access:** The endpoint verifies signed Keiki dispatches using your signing secret, or Keiki's platform signature if no secret is configured. Set `KEIKI_AGENT_ID` to bind the endpoint to one agent. By default only direct phone or email chats listed in `ALLOWED_SENDERS` can run commands; an empty list denies all senders. `ALLOW_ALL_SENDERS=true` bypasses this filter, including for Keiki Dashboard Live Test. Use it only in an isolated test setup, never on a public line. Platform notices do not run commands.
- **Workspaces:** `WORKSPACE_DIR` defaults to the current directory. Set `ALLOWED_REPOS=app=/srv/app,/srv/docs` to permit only those directories (`docs` is named from its path). The matching `WORKSPACE_DIR` is selected first, or the first listed workspace if there is no match. A directory selection is not an OS sandbox; use a dedicated low-privilege user or isolated VM and keep sensitive files out of reach.
- **Permissions:** `CLAUDE_PERMISSION_MODE` defaults to `default`. Use `plan` for read-only use or `acceptEdits` to let Claude apply edits. In any mode other than `bypassPermissions`, requests for interactive tool approval are denied; run commands that need approval in a local terminal. `bypassPermissions` disables the SDK's approval checks, including for shell commands. It is host-only and unsafe on a host with sensitive files or credentials. A prompt is not an enforcement boundary.
- **Runtime:** `CLAUDE_MODEL` optionally overrides the SDK default; `CLAUDE_MAX_TURNS` defaults to 15. The server listens on loopback at `PORT` (default `3000`). The local session index defaults to `.data/sessions.json`; Claude keeps its transcripts in its own home directory.
- **Privacy:** Messages and replies pass through Keiki and your model provider. Do not text secrets. Keep `.env` and session data private.

```sh
bun run typecheck
bun test
```
