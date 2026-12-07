// This is the main code file for the Talk to Figma MCP plugin
// It runs commands from the MCP server; most work goes through execute_code + the `h` helpers

// Helper function for progress updates
async function sendProgressUpdate(
  commandId,
  commandType,
  status,
  progress,
  totalItems,
  processedItems,
  message,
  payload = null
) {
  const update = {
    type: "command_progress",
    commandId,
    commandType,
    status,
    progress,
    totalItems,
    processedItems,
    message,
    timestamp: Date.now(),
  };

  // Add optional chunk information if present
  if (payload) {
    if (
      payload.currentChunk !== undefined &&
      payload.totalChunks !== undefined
    ) {
      update.currentChunk = payload.currentChunk;
      update.totalChunks = payload.totalChunks;
      update.chunkSize = payload.chunkSize;
    }
    update.payload = payload;
  }

  // Send to UI
  figma.ui.postMessage(update);
  console.log(`Progress update: ${status} - ${progress}% - ${message}`);

  // Yield so the Figma plugin sandbox flushes postMessage to ui.html
  // before the next iteration begins
  await new Promise((resolve) => setTimeout(resolve, 0));

  return update;
}

// Show UI
figma.showUI(__html__, { width: 440, height: 640 });

// Plugin commands from UI
figma.ui.onmessage = async (msg) => {
  switch (msg.type) {
    case "notify":
      figma.notify(msg.message);
      break;
    case "execute-command":
      // Execute commands received from UI (which gets them from WebSocket)
      try {
        const result = await handleCommand(msg.command, msg.params);
        figma.ui.postMessage({
          type: "command-result",
          id: msg.id,
          result,
        });
      } catch (error) {
        figma.ui.postMessage({
          type: "command-error",
          id: msg.id,
          error: error.message || "Error executing command",
        });
      }
      break;
  }
};

// Listen for plugin commands from menu
figma.on("run", ({ command }) => {
  figma.ui.postMessage({ type: "auto-connect" });
});

// Handle commands from UI
async function handleCommand(command, params) {
  switch (command) {
    case "execute_code":
      return await executeCode(params);
    case "get_document_info":
      return await getDocumentInfo();
    case "get_selection":
      return getSelection();
    case "get_node_info":
      return await getNodeInfo(params);
    case "export_node_as_image":
      return await h.export(params.nodeId, { format: params.format, scale: params.scale });
    case "set_image_fill":
      return await setImageFill(params);
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

// =====================================================================
// h — helper library, in scope as `h` inside every execute_code call.
// Each helper has a one-line doc comment; execute_code's tool description
// lists the same signatures so Claude knows they exist.
// Plain Figma Plugin API is always available too (`figma`).
// =====================================================================

const h = {};

// Id and log buffer of the execute_code run in progress (used by h.progress and hlog)
let currentCommandId = null;
let currentLogs = null;

// Record a helper warning in the current execute_code logs (and the plugin console)
function hlog(message) {
  if (currentLogs) currentLogs.push(message);
  console.warn(message);
}

// ---------- runtime ----------

// h.sleep(ms) -> Promise; h.sleep(0) yields so Figma can repaint during long loops
h.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 0));

// h.progress(percent, message) -> reports progress to the plugin log and server; resets the server's inactivity timer
h.progress = async (percent, message) => {
  if (!currentCommandId) return;
  await sendProgressUpdate(
    currentCommandId,
    "execute_code",
    "in_progress",
    typeof percent === "number" ? Math.round(percent) : 0,
    0,
    0,
    String(message || "")
  );
};

// h.page() -> the current page, loaded (dynamic-page mode needs loadAsync before reading children)
h.page = async () => {
  await figma.currentPage.loadAsync();
  return figma.currentPage;
};

// ---------- nodes ----------

// h.node(idOrNode) -> node; throws "Node not found" for a bad id; passes nodes through unchanged
h.node = async (id) => {
  if (id && typeof id === "object") return id;
  const node = await figma.getNodeByIdAsync(String(id));
  if (!node) throw new Error(`Node not found: ${id}`);
  return node;
};

// h.nodes(ids) -> nodes in the same order; throws on the first missing id
h.nodes = (ids) => Promise.all([].concat(ids).map(h.node));

// h.summary(node) -> {id, name, type, x, y, width, height, children} (children is a count) — what execute_code returns for raw nodes
h.summary = (node) => {
  const s = { id: node.id, name: node.name, type: node.type };
  if ("x" in node) {
    s.x = node.x;
    s.y = node.y;
  }
  if ("width" in node) {
    s.width = node.width;
    s.height = node.height;
  }
  if ("children" in node) s.children = node.children.length;
  return s;
};

// h.info(idOrNode, {depth}) -> REST-style JSON (hex colours, text style, bounding box); children below `depth` become a childCount (default: unlimited)
h.info = async (id, opts) => {
  const node = await h.node(id);
  const depth = opts && typeof opts.depth === "number" ? opts.depth : -1;
  const response = await node.exportAsync({ format: "JSON_REST_V1" });
  return filterRestNode(response.document, depth);
};

function filterRestNode(node, depth) {
  if (node.type === "VECTOR") return null;
  const out = { id: node.id, name: node.name, type: node.type };
  const cleanPaint = (paint) => {
    const p = Object.assign({}, paint);
    delete p.boundVariables;
    delete p.imageRef;
    if (p.color) p.color = h.hex(p.color);
    if (p.gradientStops) {
      p.gradientStops = p.gradientStops.map((stop) => ({
        position: stop.position,
        color: h.hex(stop.color),
      }));
    }
    return p;
  };
  if (node.fills && node.fills.length) out.fills = node.fills.map(cleanPaint);
  if (node.strokes && node.strokes.length) out.strokes = node.strokes.map(cleanPaint);
  if (node.cornerRadius !== undefined) out.cornerRadius = node.cornerRadius;
  if (node.absoluteBoundingBox) out.absoluteBoundingBox = node.absoluteBoundingBox;
  if (node.characters) out.characters = node.characters;
  if (node.style) {
    out.style = {
      fontFamily: node.style.fontFamily,
      fontStyle: node.style.fontStyle,
      fontWeight: node.style.fontWeight,
      fontSize: node.style.fontSize,
      textAlignHorizontal: node.style.textAlignHorizontal,
      letterSpacing: node.style.letterSpacing,
      lineHeightPx: node.style.lineHeightPx,
    };
  }
  if (node.children) {
    if (depth === 0) {
      out.childCount = node.children.length;
    } else {
      out.children = node.children
        .map((child) => filterRestNode(child, depth - 1))
        .filter((child) => child !== null);
    }
  }
  return out;
}

// h.append(node, parent?) -> node; appends to parent (id or node) or the current page; errors if the parent can't hold children
h.append = async (node, parent) => {
  const target = parent ? await h.node(parent) : figma.currentPage;
  if (!("appendChild" in target)) {
    throw new Error(`Parent does not support children: ${target.id} (${target.type})`);
  }
  target.appendChild(node);
  return node;
};

// h.setParent(node, parent, {index, x, y}) -> node; reparents keeping its on-canvas position unless x/y given; refuses to create a cycle
h.setParent = async (nodeOrId, parentOrId, opts) => {
  const o = opts || {};
  const node = await h.node(nodeOrId);
  const parent = await h.node(parentOrId);
  if (!("appendChild" in parent)) {
    throw new Error(`Parent does not support children: ${parent.id} (${parent.type})`);
  }
  for (let a = parent; a; a = a.parent) {
    if (a.id === node.id) throw new Error("Cannot move a node into its own subtree");
  }
  const abs = "absoluteTransform" in node ? node.absoluteTransform : null;
  if (o.index !== undefined) parent.insertChild(o.index, node);
  else parent.appendChild(node);
  if (o.x !== undefined && o.y !== undefined) {
    node.x = o.x;
    node.y = o.y;
  } else if (abs && "x" in node) {
    const pAbs = "absoluteTransform" in parent ? parent.absoluteTransform : [[1, 0, 0], [0, 1, 0]];
    node.x = abs[0][2] - pAbs[0][2];
    node.y = abs[1][2] - pAbs[1][2];
  }
  return node;
};

// h.remove(idsOrNodes) -> [{id, ok, error?}]; deletes each node, recording failures instead of stopping
h.remove = async (ids) => {
  const results = [];
  for (const id of [].concat(ids)) {
    const label = id && typeof id === "object" ? id.id : String(id);
    try {
      (await h.node(id)).remove();
      results.push({ id: label, ok: true });
    } catch (error) {
      results.push({ id: label, ok: false, error: error.message });
    }
  }
  return results;
};

// h.find(root?, types) -> [summary] of descendants of root (default: current page) whose type is in `types`, e.g. ["FRAME","TEXT"]
h.find = async (root, types) => {
  const node = root ? await h.node(root) : await h.page();
  if (!("findAllWithCriteria" in node)) return [];
  return node.findAllWithCriteria({ types: [].concat(types) }).map(h.summary);
};

// ---------- colour ----------

// h.color(c) -> {r, g, b, a} in 0-1 from "#rgb", "#rrggbb", "#rrggbbaa" or {r, g, b, a?}
h.color = (c) => {
  if (typeof c === "string") {
    let hex = c.replace(/^#/, "");
    if (hex.length === 3 || hex.length === 4) hex = hex.split("").map((ch) => ch + ch).join("");
    if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) throw new Error(`Bad colour: ${c}`);
    const n = (i) => parseInt(hex.slice(i, i + 2), 16) / 255;
    return { r: n(0), g: n(2), b: n(4), a: hex.length === 8 ? n(6) : 1 };
  }
  if (!c || typeof c !== "object") throw new Error(`Bad colour: ${c}`);
  return {
    r: Number(c.r) || 0,
    g: Number(c.g) || 0,
    b: Number(c.b) || 0,
    a: c.a === undefined ? 1 : Number(c.a),
  };
};

// h.solid(c) -> SOLID paint for fills/strokes from any h.color input (alpha becomes paint opacity)
h.solid = (c) => {
  const { r, g, b, a } = h.color(c);
  return { type: "SOLID", color: { r, g, b }, opacity: a };
};

// h.hex(color) -> "#rrggbb", or "#rrggbbaa" when alpha < 1, from {r, g, b, a?}
h.hex = (color) => {
  const parts = [color.r, color.g, color.b];
  if (color.a !== undefined && Math.round(color.a * 255) !== 255) parts.push(color.a);
  return "#" + parts.map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("");
};

// ---------- text ----------

const WEIGHT_STYLES = {
  100: "Thin",
  200: "Extra Light",
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semi Bold",
  700: "Bold",
  800: "Extra Bold",
  900: "Black",
};

// h.fontStyle(weight) -> Inter-style name for a numeric weight (400 -> "Regular", 700 -> "Bold")
h.fontStyle = (weight) => WEIGHT_STYLES[weight] || "Regular";

// h.loadFonts(x) -> FontName[]; loads every font used by a text node, a container's text descendants, a FontName, or an array of any of these (handles mixed fonts)
h.loadFonts = async (x) => {
  const fonts = new Map();
  const add = (f) => {
    if (f && f !== figma.mixed) fonts.set(`${f.family}::${f.style}`, f);
  };
  const addText = (t) => {
    if (t.fontName !== figma.mixed) add(t.fontName);
    else for (const seg of t.getStyledTextSegments(["fontName"])) add(seg.fontName);
  };
  for (const item of [].concat(x)) {
    if (!item) continue;
    if (item.type === "TEXT") addText(item);
    else if (typeof item.family === "string") add(item);
    else if ("findAllWithCriteria" in item) item.findAllWithCriteria({ types: ["TEXT"] }).forEach(addText);
  }
  const list = Array.from(fonts.values());
  await Promise.all(list.map((f) => figma.loadFontAsync(f)));
  return list;
};

// h.setText(node, str, {fallback}) -> node; loads the node's fonts first, switching to `fallback` (default Inter Regular) if one is unavailable
h.setText = async (nodeOrId, str, opts) => {
  const node = await h.node(nodeOrId);
  if (node.type !== "TEXT") throw new Error(`Not a text node: ${node.id} (${node.type})`);
  try {
    await h.loadFonts(node);
  } catch (error) {
    const fallback = (opts && opts.fallback) || { family: "Inter", style: "Regular" };
    hlog(`warn: font unavailable on ${node.id}, using ${fallback.family} ${fallback.style}: ${error.message}`);
    await figma.loadFontAsync(fallback);
    node.fontName = fallback;
  }
  node.characters = String(str);
  return node;
};

// h.setTexts([{nodeId, text}]) -> [{nodeId, ok, error?}]; batch h.setText that keeps going past failures
h.setTexts = async (items) => {
  const results = [];
  for (let i = 0; i < items.length; i++) {
    const { nodeId, text } = items[i];
    try {
      await h.setText(nodeId, text);
      results.push({ nodeId, ok: true });
    } catch (error) {
      results.push({ nodeId, ok: false, error: error.message });
    }
    if (i % 50 === 49) await h.progress(((i + 1) / items.length) * 100, `Set ${i + 1}/${items.length} texts`);
  }
  return results;
};

// h.text(str, {x, y, size, weight, style, family, color, name, parent}) -> new TEXT node (font loaded; default Inter Regular 14, black)
h.text = async (str, opts) => {
  const o = opts || {};
  const font = { family: o.family || "Inter", style: o.style || h.fontStyle(o.weight || 400) };
  await figma.loadFontAsync(font);
  const node = figma.createText();
  node.fontName = font;
  if (o.size) node.fontSize = o.size;
  node.characters = String(str);
  if (o.color !== undefined) node.fills = [h.solid(o.color)];
  if (o.name) node.name = o.name;
  await h.append(node, o.parent);
  if (o.x !== undefined) node.x = o.x;
  if (o.y !== undefined) node.y = o.y;
  return node;
};

// h.scanText(root?, {chunk}) -> [{id, name, characters, fontFamily, fontStyle, fontSize, x, y, width, height, path, depth}] for visible text under root (default: page); yields every `chunk` nodes (default 200)
h.scanText = async (root, opts) => {
  const start = root ? await h.node(root) : await h.page();
  const chunk = (opts && opts.chunk) || 200;
  const out = [];
  let seen = 0;
  const walk = async (node, path, depth) => {
    if (node.visible === false) return;
    const here = path.concat(node.name || `Unnamed ${node.type}`);
    if (node.type === "TEXT") {
      const font = node.fontName === figma.mixed ? null : node.fontName;
      out.push({
        id: node.id,
        name: node.name,
        characters: node.characters,
        fontFamily: font ? font.family : "mixed",
        fontStyle: font ? font.style : "mixed",
        fontSize: node.fontSize === figma.mixed ? "mixed" : node.fontSize,
        x: node.x,
        y: node.y,
        width: node.width,
        height: node.height,
        path: here.join(" > "),
        depth,
      });
    }
    if (++seen % chunk === 0) {
      await h.progress(null, `Scanned ${seen} nodes, ${out.length} text so far`);
      await h.sleep(0);
    }
    if ("children" in node) {
      for (const child of node.children) await walk(child, here, depth + 1);
    }
  };
  await walk(start, [], 0);
  return out;
};

// ---------- images & export ----------

const EXPORT_MIME = {
  PNG: "image/png",
  JPG: "image/jpeg",
  SVG: "image/svg+xml",
  PDF: "application/pdf",
};

// h.b64encode(bytes) -> base64 string (the sandbox has no btoa)
h.b64encode = (bytes) => figma.base64Encode(bytes);

// h.b64decode(str) -> Uint8Array; accepts a data: URI prefix (the sandbox has no atob)
h.b64decode = (str) => figma.base64Decode(String(str).replace(/^data:[^;,]+;base64,/, ""));

// h.export(idOrNode, {format, scale}) -> {base64, mimeType, bytes}; format PNG|JPG|SVG|PDF (default PNG); scale applies to PNG/JPG (default 1)
h.export = async (id, opts) => {
  const o = opts || {};
  const node = await h.node(id);
  const format = String(o.format || "PNG").toUpperCase();
  if (!EXPORT_MIME[format]) throw new Error(`Unsupported export format: ${format}`);
  if (!("exportAsync" in node)) throw new Error(`Node cannot be exported: ${node.id} (${node.type})`);
  const settings = { format };
  if (format === "PNG" || format === "JPG") {
    settings.constraint = { type: "SCALE", value: o.scale || 1 };
  }
  const bytes = await node.exportAsync(settings);
  return { base64: h.b64encode(bytes), mimeType: EXPORT_MIME[format], bytes: bytes.length };
};

// h.exportPng(idOrNode, {scale}) -> base64 PNG string
h.exportPng = async (id, opts) => (await h.export(id, { format: "PNG", scale: opts && opts.scale })).base64;

// h.imageFill(node, base64, {scaleMode}) -> {imageHash, width, height}; replaces the node's fills with an image (PNG/JPG/GIF/WEBP, max 4096px); scaleMode FILL|FIT|CROP|TILE
h.imageFill = async (nodeOrId, base64, opts) => {
  const node = await h.node(nodeOrId);
  if (!("fills" in node)) throw new Error(`Node does not support fills: ${node.id} (${node.type})`);
  const scaleMode = (opts && opts.scaleMode) || "FILL";
  let image;
  try {
    image = figma.createImage(h.b64decode(base64));
  } catch (error) {
    throw new Error(`Figma rejected the image (PNG/JPG/GIF/WEBP up to 4096x4096): ${error.message}`);
  }
  node.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode }];
  let size = {};
  try {
    size = await image.getSizeAsync();
  } catch (error) {
    // size is informational only
  }
  return { imageHash: image.hash, width: size.width, height: size.height };
};

// ---------- components & styles ----------

// h.components() -> [{id, name, key, page}] for local components on every page (loads each page)
h.components = async () => {
  const out = [];
  const pages = figma.root.children;
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    await page.loadAsync();
    for (const c of page.findAllWithCriteria({ types: ["COMPONENT"] })) {
      out.push({ id: c.id, name: c.name, key: c.key, page: page.name });
    }
    await h.progress(((i + 1) / pages.length) * 100, `Scanned page ${page.name}`);
  }
  return out;
};

// h.instance(idOrKey, {x, y, parent}) -> new INSTANCE; a local COMPONENT id (contains ":") or a published library component key
h.instance = async (idOrKey, opts) => {
  const o = opts || {};
  let component;
  if (String(idOrKey).includes(":")) {
    component = await h.node(idOrKey);
    if (component.type !== "COMPONENT") {
      throw new Error(`Not a COMPONENT: ${component.id} (${component.type}); use h.components() for ids`);
    }
  } else {
    component = await figma.importComponentByKeyAsync(String(idOrKey));
  }
  const instance = component.createInstance();
  await h.append(instance, o.parent);
  if (o.x !== undefined) instance.x = o.x;
  if (o.y !== undefined) instance.y = o.y;
  return instance;
};

// h.copyOverrides(sourceInstance, targetInstances) -> [{id, applied, error?}]; swaps each target to the source's main component and copies its overrides
h.copyOverrides = async (sourceId, targetIds) => {
  const source = await h.node(sourceId);
  if (source.type !== "INSTANCE") throw new Error(`Source is not an instance: ${source.id}`);
  const main = await source.getMainComponentAsync();
  if (!main) throw new Error("Source instance has no main component");
  const overrides = source.overrides || [];
  const results = [];
  for (const targetId of [].concat(targetIds)) {
    let target;
    try {
      target = await h.node(targetId);
      if (target.type !== "INSTANCE") throw new Error(`Not an instance (${target.type})`);
      target.swapComponent(main);
      let applied = 0;
      for (const override of overrides) {
        if (!override.id || !override.overriddenFields || !override.overriddenFields.length) continue;
        // Override ids are paths rooted at the instance; re-root them on the target
        const dst = await figma.getNodeByIdAsync(override.id.replace(source.id, target.id));
        const src = await figma.getNodeByIdAsync(override.id);
        if (!dst || !src) continue;
        let any = false;
        for (const field of override.overriddenFields) {
          try {
            if (field === "componentProperties") {
              if (src.componentProperties && dst.componentProperties) {
                const props = {};
                for (const key in src.componentProperties) props[key] = src.componentProperties[key].value;
                dst.setProperties(props);
                any = true;
              }
            } else if (field === "characters" && dst.type === "TEXT") {
              await h.loadFonts(dst);
              dst.characters = src.characters;
              any = true;
            } else if (field in dst) {
              dst[field] = src[field];
              any = true;
            }
          } catch (error) {
            hlog(`warn: could not copy ${field} to ${dst.id}: ${error.message}`);
          }
        }
        if (any) applied++;
      }
      results.push({ id: target.id, applied });
    } catch (error) {
      results.push({ id: String(target ? target.id : targetId), applied: 0, error: error.message });
    }
  }
  return results;
};

// h.styles() -> {colors, texts, effects, grids} local styles with id, name, key (+ paint / font info)
h.styles = async () => {
  const [colors, texts, effects, grids] = await Promise.all([
    figma.getLocalPaintStylesAsync(),
    figma.getLocalTextStylesAsync(),
    figma.getLocalEffectStylesAsync(),
    figma.getLocalGridStylesAsync(),
  ]);
  const base = (s) => ({ id: s.id, name: s.name, key: s.key });
  return {
    colors: colors.map((s) => Object.assign(base(s), { paint: s.paints[0] })),
    texts: texts.map((s) => Object.assign(base(s), { fontSize: s.fontSize, fontName: s.fontName })),
    effects: effects.map(base),
    grids: grids.map(base),
  };
};

// ---------- annotations & prototyping ----------

// h.annotations(root?) -> {nodes: [{id, name, annotations}], categories}; annotated nodes under root (default: page)
h.annotations = async (root) => {
  const start = root ? await h.node(root) : await h.page();
  const categories = await figma.annotations.getAnnotationCategoriesAsync();
  const nodes = [];
  const walk = (node) => {
    if ("annotations" in node && node.annotations && node.annotations.length) {
      nodes.push({ id: node.id, name: node.name, annotations: node.annotations });
    }
    if ("children" in node) node.children.forEach(walk);
  };
  walk(start);
  return {
    nodes,
    categories: categories.map((c) => ({ id: c.id, label: c.label, color: c.color, isPreset: c.isPreset })),
  };
};

// h.reactions(idsOrNodes) -> [{id, name, type, path, reactions}] for those nodes and descendants with prototype reactions (CHANGE_TO excluded)
h.reactions = async (ids) => {
  const out = [];
  const seen = new Set();
  const pathOf = (node) => {
    const parts = [];
    for (let n = node; n && n.parent; n = n.parent) parts.unshift(n.name);
    return parts.join(" > ");
  };
  const isChangeTo = (r) =>
    (r.action && r.action.navigation === "CHANGE_TO") ||
    (Array.isArray(r.actions) && r.actions.some((a) => a.navigation === "CHANGE_TO"));
  const walk = (node) => {
    if (seen.has(node.id)) return;
    seen.add(node.id);
    const reactions = (node.reactions || []).filter((r) => !isChangeTo(r));
    if (reactions.length) {
      out.push({ id: node.id, name: node.name, type: node.type, path: pathOf(node), reactions });
    }
    if ("children" in node) node.children.forEach(walk);
  };
  for (const node of await h.nodes(ids)) walk(node);
  return out;
};

// === builder runtime ===
// Layout helpers (frames, stacks, spacing, etc.) go here. Attach them to `h`
// and give each a one-line doc comment, then add the signature to the
// execute_code tool description in src/talk_to_figma_mcp/server.ts.

// === end builder runtime ===

// =====================================================================
// execute_code
// =====================================================================

const RESULT_LIMIT = 20000; // characters of serialised result returned to the server
const LOG_LINE_LIMIT = 500;
const LOG_COUNT_LIMIT = 200;

// True for live Figma nodes, which must never be returned raw
function isFigmaNode(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof value.id === "string" &&
    typeof value.type === "string" &&
    "parent" in value &&
    typeof value.remove === "function"
  );
}

// JSON-serialise anything: nodes -> h.summary, figma.mixed -> "mixed", circular -> "[Circular]"
function safeStringify(value, indent) {
  const seen = new WeakSet();
  const json = JSON.stringify(
    value,
    function (key, val) {
      if (val === figma.mixed) return "mixed";
      if (typeof val === "bigint") return val.toString();
      if (typeof val === "function" || typeof val === "symbol") return undefined;
      if (val instanceof Uint8Array) return `<Uint8Array ${val.length} bytes>`;
      if (isFigmaNode(val)) return h.summary(val);
      if (val !== null && typeof val === "object") {
        if (seen.has(val)) return "[Circular]";
        seen.add(val);
      }
      return val;
    },
    indent
  );
  return json === undefined ? "null" : json;
}

// console passed to user code: records each call into `logs`, then forwards to the real console
function makeConsole(logs) {
  const record = (level) =>
    function () {
      const text = Array.prototype.map
        .call(arguments, (a) => (typeof a === "string" ? a : safeStringify(a)))
        .join(" ");
      if (logs.length < LOG_COUNT_LIMIT) {
        const line = (level === "log" ? "" : level + ": ") + text;
        logs.push(line.length > LOG_LINE_LIMIT ? line.slice(0, LOG_LINE_LIMIT) + "…" : line);
      } else if (logs.length === LOG_COUNT_LIMIT) {
        logs.push(`… further log lines dropped (limit ${LOG_COUNT_LIMIT})`);
      }
      console[level].apply(console, arguments);
    };
  return { log: record("log"), info: record("info"), warn: record("warn"), error: record("error") };
}

// Runs `code` as an async function body with figma, h and a capturing console in scope.
// Returns { result, logs, error?, truncated?, originalLength? }. Never throws for user-code errors.
async function executeCode(params) {
  const { code } = params || {};
  if (!code || typeof code !== "string") {
    throw new Error("Missing or invalid code parameter");
  }

  const logs = [];
  const out = { result: null, logs };
  currentCommandId = params.commandId || null;
  currentLogs = logs;
  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const fn = new AsyncFunction("figma", "h", "console", code);
    const value = await fn(figma, h, makeConsole(logs));
    const json = safeStringify(value);
    if (json.length > RESULT_LIMIT) {
      out.result = json.slice(0, RESULT_LIMIT);
      out.truncated = true;
      out.originalLength = json.length;
    } else {
      out.result = JSON.parse(json);
    }
  } catch (error) {
    out.error = {
      type: (error && error.constructor && error.constructor.name) || "Error",
      message: error && error.message ? error.message : String(error),
      stack: error && error.stack ? error.stack : undefined,
    };
  } finally {
    currentCommandId = null;
    currentLogs = null;
  }
  return out;
}

// =====================================================================
// Fixed commands (thin wrappers over h)
// =====================================================================

async function getDocumentInfo() {
  const page = await h.page();
  return {
    currentPage: { id: page.id, name: page.name },
    pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
    children: page.children.map((node) => ({ id: node.id, name: node.name, type: node.type })),
  };
}

function getSelection() {
  const selection = figma.currentPage.selection;
  return { count: selection.length, nodes: selection.map(h.summary) };
}

// get_node_info: {nodeIds, depth} -> [{nodeId, info} | {nodeId, error}]
async function getNodeInfo(params) {
  const ids = params.nodeIds || [params.nodeId];
  return Promise.all(
    ids.map(async (nodeId) => {
      try {
        return { nodeId, info: await h.info(nodeId, { depth: params.depth }) };
      } catch (error) {
        return { nodeId, error: error.message };
      }
    })
  );
}

async function setImageFill(params) {
  const node = await h.node(params.nodeId);
  const image = await h.imageFill(node, params.imageBase64, { scaleMode: params.scaleMode });
  return Object.assign({ id: node.id, name: node.name }, image);
}
