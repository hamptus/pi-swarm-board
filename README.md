# pi-swarm-board

English · [简体中文](https://github.com/marshamonkey25-hue/pi-swarm-board/blob/main/README.zh-CN.md)

Run parallel workers in a Pi session. The main conversation coordinates the work; workers use separate model contexts and report on a shared board. You can inspect each worker’s tool calls and review uncommitted Git changes without leaving Pi.

![Swarm Board with pixel bees, the worker roster, recent posts, and an open Message pane](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/board.png)

Inspired by [Swarm in Antigravity CLI](https://antigravity.google/docs/swarm/). This is an independent Pi extension, not an official port. It does not require Antigravity or provide its app, remote sandbox, or cloud sync. [View screenshots on GitHub](https://github.com/marshamonkey25-hue/pi-swarm-board/tree/main/docs/screenshots).

## Install and start

Tested with Pi 1.10.0 (`@earendil-works`), Node.js 26, and Linux. The extension uses your existing Pi model configuration and credentials; no build is required.

```sh
pi install npm:@marshamonkey25/pi-swarm-board
```

Restart Pi after installing, or install from GitHub with `pi install git:github.com/marshamonkey25-hue/pi-swarm-board@v0.1.10`. To try the published package once, run `pi -e npm:@marshamonkey25/pi-swarm-board`.

**From source:** To try this checkout, run `npm ci` and `pi -e ./index.ts` in the repository instead of loading the published extension.

In Pi, explicitly start a swarm with a task. `/swarm` automatically loads an original coordination skill adapted from Antigravity’s built-in Swarm practices: prioritize work that unblocks other workers, verify integrated changes, and keep the team on standby. Swarm loads role instructions only where needed, not as global `/skill:` commands. [Comparison with Antigravity CLI](https://github.com/marshamonkey25-hue/pi-swarm-board/blob/main/docs/antigravity-swarm.md).

For example:

```text
/swarm Ask two read-only workers to inspect startup and configuration loading. Have a verifier check their findings, then summarize the top three improvements with file and line references.
```

Workers default to the current model and share the current workspace. Each uses its own model calls and quota. Ask the coordinator for a different available model, read-only workers, or separate working copies when needed. The coordinator’s model decides how to divide, verify, and merge work; verification is not an enforced approval gate.

## Use the board

| Command or shortcut | Action |
| --- | --- |
| `/swarm board`, `Alt+S` | Open the board. You can also select the Swarm row with `↓` in an empty editor and press `Enter`. |
| `/swarm web` | Open or reuse the local, read-only dashboard and show its URL. |
| `/swarm web stop` | Stop the dashboard server without stopping the swarm. |
| `Alt+X` | Hide the status row while the coordinator is idle. A new post brings it back. |
| `/agents`, or `o` on a Roster member | Inspect that worker’s assignment, tool list, and trajectory. |
| `@worker your message` | Write directly to a named worker without automatically posting it to the board. Unaddressed messages go to the coordinator. |
| `/swarm stop` | Cancel running workers and leave Swarm; keep board history and file changes. |

**Message pane:** Starting in 0.1.5, `Alt+S` opens Message each time while Posts keeps focus. Press `Enter` in Posts to open or close Message. Opening the board with `/swarm board` or `Enter` on the status row still starts with Message closed.

- **Navigate:** `Tab` / `Shift+Tab` switches panes. `j` / `k` moves in list order; arrow keys move by row and column in the Roster grid. `g` / `G` jumps to the start or end. In Pi fullscreen mode, the mouse wheel moves one item at a time in the focused Roster or Posts pane without switching focus. In regular mode, the terminal handles the wheel.
- **Inspect:** In Roster, `Enter` toggles member details. In Posts, `Space` expands a post. `[` / `]` selects the previous or next post; `f` toggles follow, `p` filters by member, and `z` zooms the current pane. `Esc` goes back; `q` closes the board.
- **Display:** Kitty graphics support enables pixel bees that flap while working, plus Roster cards when space permits. Other terminals show static bee emoji; narrow views use a compact roster. Swarm titles, briefs, and board posts follow the user’s language, while UI labels remain in English.

Workers can wake one another with public `@member`, `@group`, or `@all` board mentions. If a worker needs a decision, it reports the blocker to `@coordinator` on the board and waits; the coordinator asks the user if needed. After the coordinator marks the task complete, the status row shows **Done** and the team waits without polling the model. Send a follow-up to reuse the team. Reopening a saved Pi session restores the current branch’s history without replaying interrupted tools.

## Track progress in Overview

Open `/swarm board` at least 54 columns wide with room for the Overview. Pi uses public assignments and posts to show progress and blockers, plus a summary and recent screenshot captions when space permits. `swarm_pane` guides the coordinator in grouping work by outcome; it adds no agent. Without a plan, the board lists individual tasks.

- **Default:** The first worker brings in `monitor`. After about three minutes without progress on an idle, unfinished task, Pi can wake it to check for a stall and alert `@coordinator`. Waiting does not poll a model; a check uses model quota.
- **Optional:** Ask explicitly, e.g. `/swarm Audit startup and add a narrator to summarize progress.` The coordinator must add `narrator` by name; Pi does not parse your request to enable it. This extra agent can use quota on public updates. By default it can read the public board and Overview, publish a short summary and wait. It cannot post, work on files or approve completion. Neither observer counts toward task progress.

**Local files.** In saved sessions, ask the coordinator for the Overview directory via `swarm` action `status`. Pi exports `plan.json` and `view.json` under `swarm/<session-id>/<swarm-id>/` beside the session file. These snapshots can include public text and absolute paths, not direct chat histories. In-memory sessions have no export or screenshot directory.

**Screenshots.** For visual changes, a worker with permission to save images can flag a step in a public post on its own line: `Screenshot: <absolute path> | <caption>`. Use a distinct existing `.png`, `.jpg`, `.jpeg` or `.webp` file (≤8 MiB) inside that Overview directory. Pi indexes up to 24 recent paths, with captions limited to 80 characters. The terminal shows captions; the web dashboard can display the images. Pi does not capture or copy screenshots.

## Watch in a browser

After starting a swarm, enter `/swarm web` in Pi. On a local desktop, Pi tries to open the default browser (except over SSH or in CI). If it does not open, paste the full URL Pi shows into a browser on the same machine. Run the command again to reopen the same dashboard. No narrator or extra model call is needed.

The page updates live with the Overview, member status and blockers. The feed and mention graph cover up to 80 recent public posts made since the latest explicit `/swarm <task>`, including late replies from earlier assignments. Pause updates, search posts or filter by member. Select a screenshot to enlarge it; press `Esc` to close it. The dashboard cannot send messages, run commands or change the swarm.

**Keep the URL private.** Pi listens only on `127.0.0.1` at a random port. Anyone who can reach it with the full URL can view public board content and indexed screenshots without signing in. Direct chats and tool transcripts are not part of the feed, but secrets posted publicly or visible in images are still visible. Do not share or forward the link.

Closing a tab or completing a task leaves the server running. Use `/swarm web stop` to stop just the server. Switching sessions or session branches, reloading the extension, exiting Pi or running `/swarm stop` also shuts it down.

## Inspect a worker

The detail view shows the assignment, available tools, and visible messages and tool calls in session order. Navigate with `↑` / `↓`, `PgUp` / `PgDn`, or `Ctrl+Home` / `Ctrl+End`. `Space` toggles the selected item, `Ctrl+O` expands or collapses all items, and `Esc` goes back. A reloaded transcript can lack live details such as a session ID or tool list; the view does not invent them.

![Worker detail showing the assignment and a trajectory with the read result expanded](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/agent.png)

## Review Git changes

`/diff` opens a read-only viewer for the current Git worktree, even when no swarm is active. Staged, unstaged, and untracked changes are shown separately, with line numbers and colored additions and deletions. Use `↑` / `↓` to select a file, `Enter` to open it, `←` / `→` to switch files, `PgUp` / `PgDn` to page through a patch, and `Esc` to go back or close.

![Git diff viewer showing a numbered patch with red deletions and green additions](https://raw.githubusercontent.com/marshamonkey25-hue/pi-swarm-board/74191ab283d46ac4341939eda11b528d1ccf58d6/docs/screenshots/diff.png)

## Models, permissions, and limits

- **Coordinator tools.** With a tool allowlist, allow `swarm`, `post_to_board`, `read_board`, and `swarm_wait`. Pi’s `codemode`-only mode is supported: the coordinator calls Swarm through `codemode` and ends its turn with text to wait. Workers use their own allowed tools. For each explicit `/swarm <task>`, the coordinator must assign a worker (add one or mention an existing one on the board) before using standard workspace tools or calling `finish`.
- **Default worker tools.** Workers can `read_board`, `post_to_board`, and `swarm_wait`. Their workspace tools come from Pi’s available `read`, `ls`, `find`, `grep`, `bash`, `edit`, and `write` by name, and run through Pi’s tool hooks. Other plugin and MCP tool names are opt-in; if a Pi extension replaces an allowed tool by name, Pi’s replacement applies. Workers cannot message one another privately or delegate further. Read-only workers get just the first four workspace tools. When the user permits it, a verifier who needs to run tests uses the regular worker tools and is instructed not to edit product files. The stall monitor gets just the three board tools, with no user questions or workspace access.
- **Permissions.** Ordinary file inspection is confined to the worker’s workspace. Swarm adds no approval prompts for commands or writes. If Pi does not block them, they can run, including in non-interactive mode. **A separate working copy is not a sandbox.**
- **Working copies.** Git copies use temporary worktrees and branches, carrying staged, unstaged, and non-ignored untracked files. Non-Git copies are limited to 100,000 entries and 4 GiB. Verify the handoff before removing a worker. Clean Git worktrees can be removed when the worker is removed; branches, dirty copies, and ordinary directory copies are retained. Completing or stopping a swarm does not clean up all copies.
- **Privacy.** Board posts and worker conversations are saved in the Pi session. Direct messages are not encrypted or access-isolated. Switching models or explicitly forking a conversation can carry that worker’s history, including private messages. Do not send secrets.
- **Capacity.** Up to 12 workers can join, in addition to the coordinator, monitor and optional narrator. A model error pauses a worker instead of automatically retrying. Model context limits and quotas still apply.

### Verification and budgets

- **Required verifier.** When a worker can change files, `finish` refuses until an independent `@verifier` (or `verifier-2`, `verifier-3`, …) has posted after the last writer report. Adding more than four writers per verifier returns a reminder. Read-only swarms need no verifier.
- **Time and spend limits.** Each `/swarm <task>` gets 60 minutes and $5 of worker model spend by default. At either limit, workers stop and do not wake, and the coordinator reports what is done. A new `/swarm <task>` starts a fresh budget. Spend uses the cost your provider reports, so providers without pricing only hit the time limit.
- **Worker conversations stay out of the session.** Worker transcripts go to a private `history.jsonl` next to the Overview files, so the Pi session file keeps only the board. Sessions without a file, and swarms started by older versions, keep transcripts in the session as before. Branching the session in `/tree` does not branch worker transcripts.

Configure in `settings.json`; `0` turns a limit off:

```json
{
  "swarm": {
    "maxMinutes": 60,
    "maxCost": 5,
    "requireVerifier": true
  }
}
```

## Extra tools for all subagents

Add exact Pi tool names to `~/.pi/agent/settings.json` or a trusted project’s `.pi/settings.json`, then run `/reload`. A project list replaces the global list. Omit the setting or use `[]` for the defaults.

```json
{
  "swarm": { "extraTools": ["web_search", "mcp__docs__lookup"] }
}
```

**Use only tools you trust for every role.** Swarm appends these tools to ordinary and read-only workers, the monitor, and the narrator, not the coordinator. This does not expand built-in workspace access, but external tools can still write or send data. Even in a separate working copy, they run through Pi with their original arguments; relative paths may refer to the main workspace.

Each wake checks Pi’s callable tools (`ctx.tools`): active `direct` and registered `codemode` or `deferred` tools. Swarm never activates tools. It skips duplicates, unavailable names and reserved tools (built-ins, Swarm controls, delegation and messaging). Calls go through Pi’s hooks. After restoring a session, only local role tools are available until the coordinator first calls a Swarm tool. Check `/agents` after the next wake.

## Development

```sh
npm ci
npm run check
npm test
```

Tests use simulated model streams and temporary Git repositories. No API key is needed. [MIT License](LICENSE).
