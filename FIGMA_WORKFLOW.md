# Figma workflow (Talk to Figma relay)

How a project uses the local Talk to Figma setup to read and build Figma designs from Claude Code. Copy this file into a project, or point to it from the project's `CLAUDE.md` (see the snippet at the end).

```
Claude Code ←(stdio)→ TalkToFigma MCP server ←(ws :3055)→ relay ←(ws)→ Figma plugin
```

The server, relay and plugin live in `/home/radiant/dev/talk-to-figma`.

---

## One-time setup (per machine)

1. **Register the MCP server for every project** (user scope):

   ```bash
   claude mcp add TalkToFigma --scope user -- bun /home/radiant/dev/talk-to-figma/src/talk_to_figma_mcp/server.ts
   ```

   Or, for one project only, add this to its `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "TalkToFigma": {
         "command": "bun",
         "args": ["/home/radiant/dev/talk-to-figma/src/talk_to_figma_mcp/server.ts"]
       }
     }
   }
   ```

2. **Import the plugin in Figma**: Plugins → Development → Import plugin from manifest → `/home/radiant/dev/talk-to-figma/src/figma_plugin/manifest.json`.

## Every session

1. Start the relay (leave it running): `cd /home/radiant/dev/talk-to-figma && bun socket`
2. In the Figma design file, run the plugin and click **Connect**. It shows a channel name such as `k3x9p2ab`. **The channel changes every time you click Connect.**
3. In Claude Code: "join channel `k3x9p2ab`", which calls `join_channel`. Use the plugin's **copy join prompt** button to copy that message.
4. Work. The plugin's **Log** tab shows every request live: the code sent, logs, result or error, and timing.

If the plugin is closed or reconnects, it gets a new channel, so call `join_channel` again with the new name.

---

## Tools

| Tool | Use it for |
|---|---|
| `join_channel` | First call of every session |
| `execute_code` | **Almost everything**: reading, building and editing. Runs Plugin API JavaScript |
| `get_document_info` | Orientation: current page, its top-level frames, all pages |
| `get_selection` | "Work on what I selected" |
| `get_node_info` | Detailed styling of specific nodes (`depth` limits how deep it goes) |
| `export_node_as_image` | **Seeing the result.** A PNG comes back as an image Claude can look at |
| `set_image_fill` | Put a local image file or URL into a node; the server reads the file, so its bytes never enter the context |

## The loop

1. **Orient**: `get_document_info`, `get_selection`, or `get_node_info` with `depth: 1`.
2. **Build or change in one `execute_code` call.** A whole screen per call is fine (120s budget).
3. **Look**: `export_node_as_image` on the frame you built (scale 1 is enough to review).
4. **Fix** with small targeted `execute_code` calls, using the ids returned in step 2.

Return the ids of anything you create, so later calls can find it with `h.node(id)`.

---

## `execute_code` rules

The code is the **body of an async function**: top-level `await` and `return` work. In scope:

- `figma`: the Plugin API. The file uses **dynamic page loading**, so use the async APIs (`figma.getNodeByIdAsync`, `await page.loadAsync()` before reading another page's children).
- `h`: the helper library (reference below).
- `console`: captured and returned in `logs`.

It returns `{ result, logs, error?, truncated?, originalLength? }`:

- `result` is the return value as JSON. **Live nodes are turned into summaries** `{id, name, type, x, y, width, height, children}`, where `children` is a count. Return plain data, not nodes.
- `error` is `{type, message, stack}`. Logs written before the throw are kept, so `console.log` progress markers help with debugging.
- **Results over 20,000 characters are cut off** (`truncated: true`). Return ids and summaries, not whole trees.
- It **times out after 120s without progress.** In long loops, call `await h.progress(pct, "message")`. That restarts the timer and shows progress in the plugin.

### Gotchas

- **Fonts:** load a font before setting `characters`, `fontName`, `fontSize` or other text properties. `h.text(...)` and `h.setText(...)` do it for you. Otherwise use `await h.loadFonts(node)`.
- **Colours** in the raw API are 0–1 floats. Use `h.solid("#1a73e8")` for fills and strokes.
- **Auto layout:** append a child to its auto-layout parent before setting `layoutSizingHorizontal/Vertical = "FILL"`. FILL only exists inside an auto-layout parent. `"HUG"` works on auto-layout frames and on text.
- `figma.createFrame()` comes with a white fill. Set `frame.fills = []` for a transparent container.
- **Placement:** new top-level nodes land at (0,0). Put new screens beside existing content (see the pattern below) and finish with `figma.viewport.scrollAndZoomIntoView([root])`.
- Don't ask `get_node_info` for a large frame without `depth`, because the output gets huge.

---

## Patterns

### Build a screen in one call

```js
const page = await h.page();
const right = Math.max(0, ...page.children.map(n => n.x + n.width));

const root = figma.createFrame();
root.name = "Login";
root.x = right + 200;
root.resize(390, 844);
root.layoutMode = "VERTICAL";
root.paddingTop = root.paddingBottom = 64;
root.paddingLeft = root.paddingRight = 24;
root.itemSpacing = 16;
root.fills = [h.solid("#ffffff")];

await h.text("Welcome back", { parent: root, size: 28, weight: 700, color: "#111111" });
await h.text("Sign in to continue", { parent: root, size: 15, color: "#666666" });

for (const label of ["Email", "Password"]) {
  const field = figma.createFrame();
  field.name = `${label} field`;
  field.layoutMode = "HORIZONTAL";
  field.paddingLeft = field.paddingRight = 14;
  field.paddingTop = field.paddingBottom = 12;
  field.cornerRadius = 10;
  field.strokes = [h.solid("#d0d0d0")];
  root.appendChild(field);
  field.layoutSizingHorizontal = "FILL";
  field.layoutSizingVertical = "HUG";
  await h.text(label, { parent: field, size: 15, color: "#999999" });
}
await h.progress(70, "fields done");

const button = figma.createFrame();
button.name = "Sign in";
button.layoutMode = "HORIZONTAL";
button.primaryAxisAlignItems = "CENTER";
button.paddingTop = button.paddingBottom = 14;
button.cornerRadius = 10;
button.fills = [h.solid("#1a73e8")];
root.appendChild(button);
button.layoutSizingHorizontal = "FILL";
button.layoutSizingVertical = "HUG";
await h.text("Sign in", { parent: button, size: 16, weight: 600, color: "#ffffff" });

figma.viewport.scrollAndZoomIntoView([root]);
return { rootId: root.id, buttonId: button.id };
```

Then call `export_node_as_image` with `{ nodeId: rootId }` to review it.

### Read before editing

```js
const sel = figma.currentPage.selection;
if (!sel.length) throw new Error("Select a frame first");
return await h.info(sel[0], { depth: 2 });
```

### Replace text across a frame

```js
const texts = await h.scanText("12:345");
const edits = texts
  .filter(t => t.characters.includes("Lorem"))
  .map(t => ({ nodeId: t.id, text: t.characters.replace(/Lorem ipsum/g, "Real copy") }));
return await h.setTexts(edits);
```

### Use the file's components and styles

```js
const comps = await h.components();
const btn = comps.find(c => c.name === "Button/Primary");
if (!btn) return comps.map(c => c.name);
const inst = await h.instance(btn.id, { parent: "12:345" });
return h.summary(inst);
```

`h.styles()` lists local paint and text styles. Apply one with `await node.setFillStyleIdAsync(id)` or `await textNode.setTextStyleIdAsync(id)`.

### Images

Use the `set_image_fill` tool with `imagePath` (absolute path) or `imageUrl`. Create and size the target frame or rectangle in `execute_code` first.

### Clean up

```js
return await h.remove(["12:1", "12:2"]);
```

---

## Helper reference (`h`)

The authoritative list is in the `execute_code` tool description, which is generated from `src/figma_plugin/code.js`. As of this writing:

| Helper | Returns / does |
|---|---|
| `h.sleep(ms)` | Promise; `h.sleep(0)` yields so Figma can repaint during long loops |
| `h.progress(percent, message)` | Reports progress to the plugin log and server; restarts the 120s timer |
| `h.page()` | The current page, loaded |
| `h.node(idOrNode)` | Node; throws "Node not found" for a bad id; passes nodes through |
| `h.nodes(ids)` | Nodes in order; throws on the first missing id |
| `h.summary(node)` | `{id, name, type, x, y, width, height, children}` |
| `h.info(idOrNode, {depth})` | REST-style JSON with hex colours, text style and bounds; levels below `depth` become a childCount |
| `h.append(node, parent?)` | Appends to parent (id or node) or the page |
| `h.setParent(node, parent, {index, x, y})` | Reparents, keeping the on-canvas position unless x/y are given; refuses cycles |
| `h.remove(idsOrNodes)` | `[{id, ok, error?}]` |
| `h.find(root?, types)` | `[summary]` of descendants of the given types (includes hidden nodes) |
| `h.color(c)` | `{r,g,b,a}` 0–1 from `"#rgb"`, `"#rrggbb"`, `"#rrggbbaa"` or an object |
| `h.solid(c)` | SOLID paint from any colour input |
| `h.hex(color)` | `"#rrggbb"` / `"#rrggbbaa"` |
| `h.fontStyle(weight)` | `400 → "Regular"`, `700 → "Bold"`, … |
| `h.loadFonts(x)` | Loads the fonts of a text node, a container's text, a FontName, or an array of these |
| `h.setText(node, str, {fallback})` | Sets characters after loading fonts; falls back to Inter Regular if a font is missing |
| `h.setTexts([{nodeId, text}])` | Batch `setText`, `[{nodeId, ok, error?}]` |
| `h.text(str, {x, y, size, weight, style, family, color, name, parent})` | New TEXT node (default Inter Regular 14, black) |
| `h.scanText(root?, {chunk})` | Visible text under root, with characters, font, size, bounds, path, depth |
| `h.b64encode(bytes)` / `h.b64decode(str)` | Base64 ↔ `Uint8Array` (the sandbox has no btoa/atob) |
| `h.export(idOrNode, {format, scale})` | `{base64, mimeType, bytes}`; PNG, JPG, SVG or PDF |
| `h.exportPng(idOrNode, {scale})` | Base64 PNG |
| `h.imageFill(node, base64, {scaleMode})` | Image fill from base64 (prefer the `set_image_fill` tool) |
| `h.components()` | `[{id, name, key, page}]` local components on all pages |
| `h.instance(idOrKey, {x, y, parent})` | Instance of a local component id or a library key |
| `h.copyOverrides(source, targets)` | Swaps targets to the source's component and copies its overrides |
| `h.styles()` | Local colour, text, effect and grid styles |
| `h.annotations(root?)` | Annotated nodes and annotation categories |
| `h.reactions(idsOrNodes)` | Prototype reactions under the given nodes |

Layout helpers may be added under `// === builder runtime ===` in `code.js`. They show up in the tool description automatically after a restart.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Not connected to Figma. Attempting to connect...` | The relay isn't running. Start `bun socket`, then retry. |
| `Must join a channel before sending commands` | Call `join_channel` with the channel shown in the plugin. |
| Calls time out, and nothing appears in the plugin log | The plugin was reconnected and has a new channel. Re-join. |
| `Request to Figma timed out` on a big build | Split the work, or call `h.progress` inside long loops. |
| `unloaded font` / `Cannot write to node with unloaded font` | Use `h.text` / `h.setText`, or `await h.loadFonts(node)` first. |
| Result has `truncated: true` | Return less: ids, counts, or `h.summary` instead of `h.info`. |
| A change to the plugin code doesn't take effect | Close and re-run the plugin in Figma; restart Claude Code if the server or tool descriptions changed. |

---

## Snippet for a project's CLAUDE.md

```markdown
## Figma

Designs are edited through the TalkToFigma MCP (local relay). Follow
/home/radiant/dev/talk-to-figma/FIGMA_WORKFLOW.md. In short: ask me for the
plugin's channel, call join_channel, do the work in execute_code (use the `h`
helpers, return ids not nodes), and check the result with export_node_as_image.
```
