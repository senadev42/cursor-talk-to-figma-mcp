# Talk to Figma MCP

An MCP server that lets Claude Code read and edit Figma designs through a Figma plugin.

```
Claude Code ←(stdio)→ MCP server ←(WebSocket)→ relay ←(WebSocket)→ Figma plugin
```

- `src/talk_to_figma_mcp/server.ts` - MCP server (run from source by Bun, no build step)
- `src/socket.ts` - WebSocket relay that routes messages between server and plugin by channel
- `src/figma_plugin/` - Figma plugin that executes commands and shows a live request log

## Setup

1. Install [Bun](https://bun.sh) and run `bun install`.
2. Start the relay: `bun socket` (port 3055).
3. In Figma: Plugins → Development → Import plugin from manifest → `src/figma_plugin/manifest.json`. Run it and click **Connect**.
4. Open Claude Code in this repo. `.mcp.json` registers the server. Ask Claude to `join_channel` with the channel name shown in the plugin.

To use it from another project:

```bash
claude mcp add TalkToFigma -- bun /path-to-repo/src/talk_to_figma_mcp/server.ts
```

Run `bun run typecheck` to type-check the server and relay.

### Windows + WSL

Install Bun on Windows (`powershell -c "irm bun.sh/install.ps1|iex"`), uncomment `hostname: "0.0.0.0"` in `src/socket.ts`, then run `bun socket`.

## MCP Tools

The server is deliberately small. Almost everything goes through `execute_code`, which runs Plugin API JavaScript with a helper library in scope.

| Tool | What it does |
|---|---|
| `join_channel` | Join the channel shown in the plugin (required first) |
| `execute_code` | Run JS as an async function body with `figma`, `h` and `console` in scope. Returns `{ result, logs, error?, truncated?, originalLength? }`. 120s timeout, reset by `h.progress` |
| `get_document_info` | Current page, its top-level children, and the list of pages |
| `get_selection` | Selected nodes as summaries |
| `get_node_info` | Detailed info (hex colours, text, style, bounds, children) for one or more node IDs, with optional `depth` |
| `export_node_as_image` | PNG/JPG as an image, SVG as markup |
| `set_image_fill` | Fill a node with an image from a local path, URL, or base64 (the server reads files/URLs, which the plugin sandbox can't) |

### `execute_code` results

- `result`: the return value as JSON. Live Figma nodes are converted to `{id, name, type, x, y, width, height, children}` (children is a count).
- `logs`: everything passed to `console.log/info/warn/error`, plus helper warnings (e.g. a font fallback).
- `error`: `{type, message, stack}` if the code threw. `logs` up to that point are kept.
- Results over 20,000 characters are cut: `truncated: true`, `originalLength`, and `result` holds the first 20,000 characters of the JSON text.

### Helpers (`h`)

Defined in `src/figma_plugin/code.js`. The `execute_code` tool description is generated from the `// h.name(...)` doc comments there, so new helpers (e.g. in the `// === builder runtime ===` section) show up for Claude automatically after a restart.

| Helper | Returns / does |
|---|---|
| `h.sleep(ms)` | Promise; h.sleep(0) yields so Figma can repaint during long loops |
| `h.progress(percent, message)` | reports progress to the plugin log and server; resets the server's inactivity timer |
| `h.page()` | the current page, loaded (dynamic-page mode needs loadAsync before reading children) |
| `h.node(idOrNode)` | node; throws "Node not found" for a bad id; passes nodes through unchanged |
| `h.nodes(ids)` | nodes in the same order; throws on the first missing id |
| `h.summary(node)` | {id, name, type, x, y, width, height, children} (children is a count) — what execute_code returns for raw nodes |
| `h.info(idOrNode, {depth})` | REST-style JSON (hex colours, text style, bounding box); children below `depth` become a childCount (default: unlimited) |
| `h.append(node, parent?)` | node; appends to parent (id or node) or the current page; errors if the parent can't hold children |
| `h.setParent(node, parent, {index, x, y})` | node; reparents keeping its on-canvas position unless x/y given; refuses to create a cycle |
| `h.remove(idsOrNodes)` | [{id, ok, error?}]; deletes each node, recording failures instead of stopping |
| `h.find(root?, types)` | [summary] of descendants of root (default: current page) whose type is in `types`, e.g. ["FRAME","TEXT"] |
| `h.color(c)` | {r, g, b, a} in 0-1 from "#rgb", "#rrggbb", "#rrggbbaa" or {r, g, b, a?} |
| `h.solid(c)` | SOLID paint for fills/strokes from any h.color input (alpha becomes paint opacity) |
| `h.hex(color)` | "#rrggbb", or "#rrggbbaa" when alpha < 1, from {r, g, b, a?} |
| `h.fontStyle(weight)` | Inter-style name for a numeric weight (400 -> "Regular", 700 -> "Bold") |
| `h.loadFonts(x)` | FontName[]; loads every font used by a text node, a container's text descendants, a FontName, or an array of any of these (handles mixed fonts) |
| `h.setText(node, str, {fallback})` | node; loads the node's fonts first, switching to `fallback` (default Inter Regular) if one is unavailable |
| `h.setTexts([{nodeId, text}])` | [{nodeId, ok, error?}]; batch h.setText that keeps going past failures |
| `h.text(str, {x, y, size, weight, style, family, color, name, parent})` | new TEXT node (font loaded; default Inter Regular 14, black) |
| `h.scanText(root?, {chunk})` | [{id, name, characters, fontFamily, fontStyle, fontSize, x, y, width, height, path, depth}] for visible text under root (default: page); yields every `chunk` nodes (default 200) |
| `h.b64encode(bytes)` | base64 string (the sandbox has no btoa) |
| `h.b64decode(str)` | Uint8Array; accepts a data: URI prefix (the sandbox has no atob) |
| `h.export(idOrNode, {format, scale})` | {base64, mimeType, bytes}; format PNG|JPG|SVG|PDF (default PNG); scale applies to PNG/JPG (default 1) |
| `h.exportPng(idOrNode, {scale})` | base64 PNG string |
| `h.imageFill(node, base64, {scaleMode})` | {imageHash, width, height}; replaces the node's fills with an image (PNG/JPG/GIF/WEBP, max 4096px); scaleMode FILL|FIT|CROP|TILE |
| `h.components()` | [{id, name, key, page}] for local components on every page (loads each page) |
| `h.instance(idOrKey, {x, y, parent})` | new INSTANCE; a local COMPONENT id (contains ":") or a published library component key |
| `h.copyOverrides(sourceInstance, targetInstances)` | [{id, applied, error?}]; swaps each target to the source's main component and copies its overrides |
| `h.styles()` | {colors, texts, effects, grids} local styles with id, name, key (+ paint / font info) |
| `h.annotations(root?)` | {nodes: [{id, name, annotations}], categories}; annotated nodes under root (default: page) |
| `h.reactions(idsOrNodes)` | [{id, name, type, path, reactions}] for those nodes and descendants with prototype reactions (CHANGE_TO excluded) |

## Testing

With the relay running and the plugin connected in a Figma design file:

```bash
bun run test <channel>
```

This sends `execute_code` requests through the relay the same way the server does. It checks: returning the page name, creating and deleting a rectangle, editing text after `h.loadFonts`, a PNG export, a deliberate error, and truncation of an oversized result. It cleans up the nodes it creates.

## License

MIT
