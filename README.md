# Talk to Figma (lean fork)

Let Claude Code read and edit your Figma files through the Plugin API, running locally, with no per-call limits.

<img width="542" height="842" alt="The plugin window, showing the live log of requests from Claude" src="https://github.com/user-attachments/assets/2b1928f2-b5f5-4adc-a5e5-699a78df3546" />

## Why

Figma's official MCP server meters tool calls. On a Starter plan or a View/Collab seat you get a handful a month, and writing to the canvas counts, so a single design session can use them all.

Edits to a Figma file go through the Plugin API whatever route they take. This fork runs that API in a plugin on your own machine and lets Claude send it code directly, so nothing is metered.

## Setup

You need [Bun](https://bun.sh), the **Figma desktop app** (development plugins only run there) and [Claude Code](https://claude.com/claude-code).

1. **Install and start the relay.** Leave it running.

   ```bash
   git clone https://github.com/senadev42/cursor-talk-to-figma-mcp.git talk-to-figma
   cd talk-to-figma
   bun install
   bun socket
   ```

2. **Register the MCP server.** Inside this folder it's already set up by `.mcp.json`. To use it from any project:

   ```bash
   claude mcp add TalkToFigma --scope user -- bun /absolute/path/to/talk-to-figma/src/talk_to_figma_mcp/server.ts
   ```

3. **Import the plugin.** In Figma desktop: **Plugins → Development → Import plugin from manifest** → `src/figma_plugin/manifest.json`.

4. **Connect.** Run the plugin in a design file and click **Connect**. It shows a channel name; tell Claude to join it (the **copy join prompt** button copies the message for you). You get a new channel each time you connect, so rejoin after reconnecting.

## How it works

```
Claude Code ←stdio→ MCP server ←WebSocket→ relay (:3055) ←WebSocket→ Figma plugin → canvas
```

| Part | Where | What it does |
| --- | --- | --- |
| MCP server | `src/talk_to_figma_mcp/server.ts` | The tools Claude sees |
| Relay | `src/socket.ts` | Passes messages between the server and the plugin, grouped by channel |
| Plugin | `src/figma_plugin/` | Runs commands inside Figma. Plain `code.js` and `ui.html`, no build step |

## Tools

There are deliberately few. Almost everything goes through `execute_code`.

| Tool | Use it for |
| --- | --- |
| `join_channel` | Connecting to the plugin. Call it first in every session |
| `execute_code` | Creating, moving, styling and editing text. Runs Plugin API JavaScript as an async function body, with `figma` and `h` in scope, and returns `{ result, logs, error }`. Results over 20k characters are truncated and flagged |
| `get_document_info` | Pages and top-level frames |
| `get_selection` | What's selected right now |
| `get_node_info` | Details for one or more nodes |
| `export_node_as_image` | PNG, JPG, SVG or PDF export, so Claude can check its own work |
| `set_image_fill` | Putting a local file, URL or base64 image into a node, without the image passing through Claude's context |

The original upstream design had one tool per property. That took hundreds of round trips per screen and filled Claude's context with tool schemas.

### The `h` helpers

`src/figma_plugin/code.js` defines a helper library that every `execute_code` call can use: finding and summarising nodes, colours, fonts and text, exports, image fills, components, styles and more.

Each helper has a one-line comment above it in the form `// h.name(args) -> returns`. The server reads these comments at startup and lists them in the `execute_code` description, which is how Claude learns the helpers exist. To add your own, put it on `h` with one of these comments and restart the server.

### Handing data to the plugin

The relay serves files from `data/` (or `$FIGMA_DATA_DIR`) at `http://localhost:3055/data/<name>`. Inside `execute_code`, the plugin can `fetch` large JSON from there without it passing through Claude's context.

## The plugin window

The **Log** tab shows every request between Claude and Figma as it happens: the code sent, progress, logs, the result or error, and how long it took. You can filter it or show only errors. It's the quickest way to tell whether something is stuck in Claude, the relay or Figma.

## Windows + WSL

If Claude Code runs in WSL and Figma runs on Windows:

- The relay already listens on `0.0.0.0` so that Windows can reach it.
- Windows Figma can't reliably load a plugin from a WSL path. Copy `src/figma_plugin/` to the Windows side and import the manifest from there. To keep the copy in sync while you work:

  ```bash
  SRC=~/path/to/talk-to-figma/src/figma_plugin
  DST=/mnt/c/Users/<you>/figma-plugins/figma_plugin
  while inotifywait -qq -r -e close_write,create,delete "$SRC"; do
    rsync -a --delete "$SRC/" "$DST/" && echo "synced $(date +%T)"
  done
  ```

  Turn on **Plugins → Development → Hot reload plugin** and every sync reloads it.

## Developing

```bash
bun run start            # run the MCP server on its own
bun run typecheck        # type-check the server, relay and scripts
bun run test <channel>   # end-to-end test against a connected plugin
```

- Figma reads a development plugin's files fresh on every run, so the loop is save, then reload.
- **Plugins → Development → Open console** opens DevTools for both the plugin code and its UI.
- Reloading the plugin drops its connection, so it gets a new channel and Claude has to rejoin. The MCP server stays connected.
- Keep the `id` in `manifest.json` unchanged, or Figma treats the plugin as a new one.

## Safety

`execute_code` runs whatever code it's given, in whichever file the plugin is open in, with your permissions. That's the point, but keep the plugin open only in files you're happy for Claude to edit, and rely on version history.

The relay has no authentication, and it listens on all network interfaces so that WSL setups work. If you're not using WSL, change `hostname` in `src/socket.ts` to `"127.0.0.1"` so only your own machine can reach it.

## Contributing

This started as a personal tool and is shared as-is. Forks are very welcome, and it's small enough to bend to your own setup. Issues and PRs are welcome too, but there's no roadmap and replies may be slow.

## Credits

- [cursor-talk-to-figma-mcp](https://github.com/grab/cursor-talk-to-figma-mcp) by Sonny Lazuardi / Grab: the original server, relay and plugin.
- [claude-talk-to-figma-mcp](https://github.com/arinspunk/claude-talk-to-figma-mcp) by Xúlio Zé, and [figma-mcp-lightweight](https://github.com/halilc4/figma-mcp-lightweight): the Claude adaptation and the single `execute_code` idea.

## License

MIT, inherited from upstream. See [LICENSE](LICENSE).
