# Talk to Figma (lean fork)

A local bridge that lets Claude Code read and write Figma files through the Plugin API, with no per-call limits.

<img width="542" height="842" alt="image" src="https://github.com/user-attachments/assets/2b1928f2-b5f5-4adc-a5e5-699a78df3546" />

Added modification to see logs from Figma's side on what calls claude is making cause the previous version was kind of bare on that.

**This is a personal tool.** I built it for my own workflow and I'm sharing it as-is. Fork it, gut it, and bend it to your own setup. I'm not running it as a project: there's no roadmap and no promise I'll answer issues or merge PRs.

## Why it exists

Figma's official MCP server meters tool calls :/

On a Starter plan or a View/Collab seat, that's a handful of calls a month, and writing to the canvas counts. One real design session uses it all up.

Anything that edits a Figma file goes through the Plugin API anyway. This fork runs that API inside a plugin on your own machine and lets Claude send it code, so Figma's servers never meter anything.

## How it works

```
Claude Code ←stdio→ MCP server ←WebSocket→ relay (:3055) ←WebSocket→ Figma plugin → canvas
```

- **MCP server** (`src/talk_to_figma_mcp/`): the tools Claude sees.
- **Relay** (`src/socket.ts`): a plain message pipe on port 3055, with channels.
- **Plugin** (`src/cursor_mcp_plugin/`): runs commands inside Figma. Plain `code.js` + `ui.html`, no build step.

## Tools

Deliberately few:

| Tool                   | Does                                                                                                                                                           |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `join_channel`         | Connects to the plugin's channel (shown in the plugin window)                                                                                                  |
| `execute_code`         | Runs any Plugin API code as an async function body, with `figma` and `h` in scope. Returns `{ result, logs, error }`. Large results are truncated and flagged. |
| `get_document_info`    | Pages and top-level structure                                                                                                                                  |
| `get_selection`        | What's selected right now                                                                                                                                      |
| `get_node_info`        | Details for one or more nodes                                                                                                                                  |
| `export_node_as_image` | PNG/JPG/SVG/PDF export, so Claude can check its own work                                                                                                       |

Everything else (creating, moving, styling, text) is `execute_code`. The old one-tool-per-property design took hundreds of round trips per screen and filled Claude's context with tool schemas.

### The `h` helpers

`code.js` defines a small helper library that every `execute_code` call can use: font loading, text editing, chunked text scans, exports and node info. The `execute_code` tool description lists every helper with its signature, and that's how Claude learns they exist. To add your own, put them in `h` and add them to that description.

## The plugin window

The plugin includes a live log of every request between Claude and Figma: command, status and timing, with totals for requests, successes, errors, pending and average time. You can filter it and show only errors. Watching it is the easiest way to tell whether something is stuck in Claude, the relay or Figma.

## Setup

Needs [Bun](https://bun.sh), the **Figma desktop app** (development plugins only run there) and Claude Code.

```bash
git clone <your fork> talk-to-figma
cd talk-to-figma
bun install
bun socket          # leave this running
```

Register the server with Claude Code (use the absolute path):

```bash
claude mcp add TalkToFigma -- bun run /absolute/path/to/talk-to-figma/src/talk_to_figma_mcp/server.ts
```

In Figma desktop: **Plugins → Development → Import plugin from manifest** → `src/cursor_mcp_plugin/manifest.json`. Run it, then tell Claude to join the channel the plugin shows (the plugin has a "copy join prompt" button).

### Windows + WSL

If Claude Code runs in WSL and Figma runs on Windows:

- `src/socket.ts` must listen on `hostname: "0.0.0.0"`, so Windows can reach the relay.
- Windows Figma can't load a plugin from a WSL path reliably, so copy the plugin folder to the Windows side and import the manifest from there. To keep the copy in sync while developing:

```bash
SRC=~/path/to/talk-to-figma/src/cursor_mcp_plugin
DST=/mnt/c/Users/<you>/figma-plugins/cursor_mcp_plugin
while inotifywait -qq -r -e close_write,create,delete "$SRC"; do
  rsync -a --delete "$SRC/" "$DST/" && echo "synced $(date +%T)"
done
```

Turn on **Plugins → Development → Hot reload plugin** and every save reloads it.

## Developing on it

- Figma reads a dev plugin's files fresh on every run, so the loop is just save → (sync) → reload.
- **Plugins → Development → Open console** gives you DevTools for both the sandbox and the UI.
- Reloading the plugin drops its socket, so it has to rejoin the channel. The MCP server side stays connected.
- Don't change the `id` in `manifest.json`, or Figma treats the plugin as new.

## A word on `execute_code`

It runs whatever code it's given, inside whichever file the plugin is open in, with your permissions. That's the point, and it's also the risk. Keep the plugin open only in files you're happy for Claude to edit, and use version history.

## Credits

- [cursor-talk-to-figma-mcp](https://github.com/grab/cursor-talk-to-figma-mcp) by Sonny Lazuardi / Grab: the original server, relay and plugin.
- [claude-talk-to-figma-mcp](https://github.com/arinspunk/claude-talk-to-figma-mcp) by Xúlio Zé, and [figma-mcp-lightweight](https://github.com/halilc4/figma-mcp-lightweight): the Claude adaptation and the single `execute_code` idea.

## License

MIT, inherited from upstream. Keep the original copyright notice alongside your own.
