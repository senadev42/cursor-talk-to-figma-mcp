#!/usr/bin/env bun
// End-to-end test for execute_code against a live Figma plugin.
//
//   1. bun socket                     (relay)
//   2. run the plugin in a Figma design file and click Connect
//   3. bun run test <channel>         (channel shown in the plugin)
//
// Talks to the relay exactly like the MCP server does: joins the channel, then
// sends { type: "message", channel, message: { id, command, params } } and waits
// for the plugin's reply with the same id. Creates a few nodes on the current
// page and deletes them again.

export {};

const channel = process.argv[2];
const port = 3055;
if (!channel) {
  console.error("Usage: bun run test <channel>   (channel name shown in the Figma plugin)");
  process.exit(2);
}

type Reply = { result?: any; error?: string };
const waiting = new Map<string, (reply: Reply) => void>();
const ws = new WebSocket(`ws://localhost:${port}`);

ws.onmessage = (event) => {
  const data = JSON.parse(String(event.data));
  const message = data.message;
  if (message && typeof message === "object" && message.id && waiting.has(message.id)) {
    if (!("result" in message) && !("error" in message)) return;
    waiting.get(message.id)!(message);
    waiting.delete(message.id);
  }
};

function send(command: string, params: Record<string, unknown> = {}, timeoutMs = 120000): Promise<Reply> {
  const id = crypto.randomUUID();
  const isJoin = command === "join";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${command} timed out after ${timeoutMs / 1000}s (is the plugin connected to "${channel}"?)`));
    }, timeoutMs);
    waiting.set(id, (reply) => {
      clearTimeout(timer);
      resolve(reply);
    });
    ws.send(
      JSON.stringify({
        id,
        type: isJoin ? "join" : "message",
        channel,
        message: { id, command, params: { ...params, commandId: id } },
      })
    );
  });
}

// Runs code through execute_code and returns the plugin's { result, logs, error, truncated, originalLength }
async function run(code: string) {
  const reply = await send("execute_code", { code });
  if (reply.error) throw new Error(`plugin rejected command: ${reply.error}`);
  return reply.result;
}

let failures = 0;
async function test(name: string, body: () => Promise<void>) {
  const started = Date.now();
  try {
    await body();
    console.log(`✓ ${name} (${Date.now() - started}ms)`);
  } catch (error) {
    failures++;
    console.log(`✗ ${name}\n    ${error instanceof Error ? error.message : String(error)}`);
  }
}
function expect(condition: unknown, message: string, detail?: unknown) {
  if (!condition) throw new Error(message + (detail === undefined ? "" : `\n    got: ${JSON.stringify(detail).slice(0, 500)}`));
}

await new Promise<void>((resolve, reject) => {
  ws.onopen = () => resolve();
  ws.onerror = () => reject(new Error(`Cannot reach relay on ws://localhost:${port}. Is \`bun socket\` running?`));
});
await send("join", { channel }, 5000);
console.log(`Joined channel "${channel}"\n`);

await test("returns the current page name", async () => {
  const out = await run("return figma.currentPage.name;");
  expect(!out.error && typeof out.result === "string" && out.result.length > 0, "expected a page name string", out);
  console.log(`    page: ${out.result}`);
});

await test("creates and deletes a rectangle", async () => {
  const created = await run(`
    const r = figma.createRectangle();
    r.name = "execute_code test rect";
    r.resize(40, 30);
    r.fills = [h.solid("#ff5500")];
    return r;
  `);
  expect(!created.error, "create failed", created.error);
  // Raw nodes come back as summaries
  const rect = created.result;
  expect(rect && rect.type === "RECTANGLE" && rect.width === 40 && rect.height === 30, "expected a RECTANGLE summary 40x30", rect);
  expect(!("parent" in rect) && !("fills" in rect), "node should be serialised to a summary only", rect);

  const removed = await run(`
    const res = await h.remove(${JSON.stringify(rect.id)});
    return { res, gone: (await figma.getNodeByIdAsync(${JSON.stringify(rect.id)})) === null };
  `);
  expect(!removed.error && removed.result.res[0].ok && removed.result.gone, "rectangle should be deleted", removed);
});

await test("edits text after h.loadFonts", async () => {
  const out = await run(`
    const font = { family: "Inter", style: "Regular" };
    await h.loadFonts(font);
    const t = figma.createText();
    t.fontName = font;
    t.characters = "before";
    await h.loadFonts(t);
    t.characters = "after";
    t.fontSize = 18;
    const result = { characters: t.characters, fontSize: t.fontSize };
    t.remove();
    return result;
  `);
  expect(!out.error, "text edit threw", out.error);
  expect(out.result.characters === "after" && out.result.fontSize === 18, "text not updated", out.result);
});

await test("exports a node as PNG", async () => {
  const out = await run(`
    const r = figma.createRectangle();
    r.resize(20, 20);
    r.fills = [h.solid("#2266ff")];
    try {
      const png = await h.exportPng(r, { scale: 2 });
      return { length: png.length, head: png.slice(0, 8) };
    } finally {
      r.remove();
    }
  `);
  expect(!out.error, "export threw", out.error);
  // "iVBORw0K" is the base64 of the PNG signature
  expect(out.result.head === "iVBORw0K" && out.result.length > 50, "expected base64 PNG data", out.result);
});

await test("reports a deliberate error with message, stack and earlier logs", async () => {
  const out = await run(`
    console.log("about to fail");
    throw new Error("deliberate failure");
  `);
  expect(out.error, "expected an error", out);
  expect(out.error.message === "deliberate failure", "wrong error message", out.error);
  expect(typeof out.error.stack === "string" && out.error.stack.length > 0, "missing stack", out.error);
  expect(out.logs[0] === "about to fail", "logs before the error should be kept", out.logs);
});

await test("truncates an oversized return value", async () => {
  const out = await run(`return "x".repeat(50000);`);
  expect(!out.error, "oversized return threw", out.error);
  expect(out.truncated === true, "expected truncated: true", { truncated: out.truncated });
  expect(out.originalLength === 50002, "originalLength should be the full JSON length (50000 + quotes)", {
    originalLength: out.originalLength,
  });
  expect(typeof out.result === "string" && out.result.length === 20000, "result should be the first 20000 chars", {
    length: out.result && out.result.length,
  });
});

console.log(failures ? `\n${failures} test(s) failed` : "\nAll tests passed");
ws.close();
process.exit(failures ? 1 : 0);
