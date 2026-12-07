# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

MCP (Model Context Protocol) server that bridges Claude Code with Figma. Three components communicate in a pipeline:

```
Claude Code ←(stdio)→ MCP Server ←(WebSocket)→ WebSocket Relay ←(WebSocket)→ Figma Plugin
```

## Build & Development Commands

```bash
bun install              # Install dependencies
bun socket               # Start WebSocket relay server (port 3055)
bun run start            # Run the MCP server (from source, no build step)
bun run typecheck        # Type-check server, relay and scripts (tsc --noEmit)
bun run test <channel>   # End-to-end execute_code test against a live plugin
```

The only test is `scripts/test-execute-code.ts` (needs Figma open with the plugin connected). No linter. `.mcp.json` (committed) points Claude Code at `src/talk_to_figma_mcp/server.ts`.

## Architecture

### MCP Server (`src/talk_to_figma_mcp/server.ts`)
The main server implementing the MCP protocol via `@modelcontextprotocol/sdk`. Exposes 7 tools: `join_channel`, `execute_code` (the main path), `get_document_info`, `get_selection`, `get_node_info`, `export_node_as_image`, `set_image_fill`. The `execute_code` description is built at startup from the `// h.*` doc comments in `code.js`. Communicates with Claude Code over stdio and with the WebSocket relay via `ws`. Each request gets a UUID, is tracked in a `pendingRequests` Map with timeout/promise callbacks, and resolves when the plugin responds.

### WebSocket Relay (`src/socket.ts`)
Lightweight Bun WebSocket server on port 3055 (hard-coded in `src/socket.ts`). Routes messages between MCP server and Figma plugin using channel-based isolation. Clients call `join` to enter a channel; messages broadcast only within the same channel.

### Figma Plugin (`src/figma_plugin/`)
Runs inside Figma. `code.js` is the plugin main thread: a small command dispatcher, the `h` helper library (in scope for execute_code; one `// h.name(args) -> returns` doc comment per helper, which also feeds the tool description), and the execute_code runner (captures console, serialises nodes, caps results at 20k chars). `ui.html` is the plugin UI: WebSocket connection management plus a live request log (params, progress, results, errors). `manifest.json` declares permissions (dynamic-page access, localhost network). The plugin is **not built/bundled** — `code.js` is written directly as the runtime artifact.

## Key Patterns

- **Colors**: Figma uses RGBA 0-1 floats. `h.solid`/`h.color` accept hex strings; `h.info` reports colours as hex.
- **Logging**: All logs go to stderr. Stdout is reserved for MCP protocol messages.
- **Timeouts**: 30s default per command, 120s for `execute_code`. A progress update restarts the request's own timeout.
- **Adding helpers**: put them on `h` in `code.js` (layout helpers go in `// === builder runtime ===`) with a `// h.name(args) -> returns` comment directly above.
- **Reconnection**: WebSocket auto-reconnects after 2 seconds on disconnect.

## Setup

1. `bun install`
2. `bun socket` in one terminal (WebSocket relay)
3. In Figma: Plugins → Development → Import plugin from manifest → `src/figma_plugin/manifest.json`
4. Run the plugin, click Connect, then ask Claude Code to `join_channel` with the channel shown in the plugin
