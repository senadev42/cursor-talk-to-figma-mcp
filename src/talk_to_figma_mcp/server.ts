#!/usr/bin/env bun

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import WebSocket from "ws";
import { readFile } from "fs/promises";
import { readFileSync } from "fs";

// Progress update sent by the plugin while a command runs
interface CommandProgressUpdate {
  type: "command_progress";
  commandId: string;
  commandType: string;
  status: "started" | "in_progress" | "completed" | "error";
  progress: number;
  message: string;
  timestamp: number;
}

// All logs go to stderr; stdout carries the MCP protocol
const logger = {
  info: (message: string) => process.stderr.write(`[INFO] ${message}\n`),
  debug: (message: string) => process.stderr.write(`[DEBUG] ${message}\n`),
  warn: (message: string) => process.stderr.write(`[WARN] ${message}\n`),
  error: (message: string) => process.stderr.write(`[ERROR] ${message}\n`),
};

// WebSocket connection and request tracking
let ws: WebSocket | null = null;
const pendingRequests = new Map<
  string,
  {
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
    timeout: ReturnType<typeof setTimeout>;
    timeoutMs: number;
  }
>();
let currentChannel: string | null = null;

const server = new McpServer({
  name: "TalkToFigmaMCP",
  version: "2.0.0",
});

// --server=<host> connects to a remote relay over wss
const serverArg = process.argv.slice(2).find((arg) => arg.startsWith("--server="));
const serverUrl = serverArg ? serverArg.split("=")[1] : "localhost";
const WS_URL = serverUrl === "localhost" ? `ws://${serverUrl}` : `wss://${serverUrl}`;

type FigmaCommand =
  | "join"
  | "execute_code"
  | "get_document_info"
  | "get_selection"
  | "get_node_info"
  | "export_node_as_image"
  | "set_image_fill";

const DEFAULT_TIMEOUT_MS = 30000;
const EXECUTE_CODE_TIMEOUT_MS = 120000;

const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) }],
});
const errorText = (prefix: string, error: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
    },
  ],
  isError: true,
});

// One line per `h` helper, read from the doc comments in the plugin so the list never drifts
function helperDocs(): string {
  try {
    const source = readFileSync(new URL("../figma_plugin/code.js", import.meta.url), "utf8");
    const lines = source
      .split("\n")
      .filter((line) => /^\/\/ h\.\w+\(/.test(line))
      .map((line) => "- " + line.slice(3));
    return lines.length ? lines.join("\n") : "(no helpers found)";
  } catch {
    return "(helper list unavailable: src/figma_plugin/code.js not found)";
  }
}

// ---------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------

server.tool(
  "join_channel",
  "Join the channel shown in the Figma plugin. Required once before any other tool.",
  {
    channel: z.string().describe("The channel name shown in the plugin"),
  },
  async ({ channel }) => {
    try {
      await joinChannel(channel);
      return text(`Joined channel: ${channel}`);
    } catch (error) {
      return errorText("Error joining channel", error);
    }
  }
);

server.tool(
  "execute_code",
  `Run Figma Plugin API JavaScript inside the plugin. This is the main way to read and change the document.

The code is the body of an async function: top-level \`await\` and \`return\` work. In scope:
- \`figma\`: the Figma Plugin API (documentAccess is dynamic-page: use getNodeByIdAsync, and await page.loadAsync() before reading other pages)
- \`h\`: helper library (below). Prefer it for fonts, text, export, images, components and reparenting.
- \`console\`: log/info/warn/error are captured and returned in \`logs\`

Returns JSON { result, logs, error?, truncated?, originalLength? }.
- \`result\` is your return value, JSON-serialised. Figma nodes are converted to {id, name, type, x, y, width, height, children (count)}; never rely on getting a live node back. Return plain data (ids, names, numbers).
- Results over ~20k characters are cut off: \`truncated: true\`, \`originalLength\`, and \`result\` holds the first 20k characters of the JSON text. Return less (summaries, ids) when that happens.
- On a thrown error, \`error\` has {type, message, stack}; anything logged before the error is still in \`logs\`.
- Text: fonts must be loaded before editing characters or font properties. Use h.text / h.setText, or await h.loadFonts(node) before touching text yourself.
- Colours in the Figma API are 0-1 floats; h.solid("#hex") builds a paint.
- Times out after 120s without progress; call h.progress(percent, message) in long loops to keep it alive and show progress in the plugin.

Helpers on \`h\`:
${helperDocs()}`,
  {
    code: z
      .string()
      .min(1)
      .describe("Body of an async function. Has `figma`, `h` and `console` in scope. Use `return` to send data back."),
  },
  async ({ code }) => {
    try {
      const result = await sendCommandToFigma("execute_code", { code }, EXECUTE_CODE_TIMEOUT_MS);
      return {
        content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
        isError: Boolean((result as { error?: unknown })?.error),
      };
    } catch (error) {
      return errorText("Error executing code", error);
    }
  }
);

server.tool(
  "get_document_info",
  "Get the current page (id, name, top-level children) and the list of pages",
  {},
  async () => {
    try {
      return text(await sendCommandToFigma("get_document_info"));
    } catch (error) {
      return errorText("Error getting document info", error);
    }
  }
);

server.tool(
  "get_selection",
  "Get the current selection as node summaries {id, name, type, x, y, width, height, children}",
  {},
  async () => {
    try {
      return text(await sendCommandToFigma("get_selection"));
    } catch (error) {
      return errorText("Error getting selection", error);
    }
  }
);

server.tool(
  "get_node_info",
  "Get detailed info for one or more nodes: fills/strokes as hex, corner radius, bounding box, text and text style, children. Returns [{nodeId, info} | {nodeId, error}].",
  {
    nodeIds: z.array(z.string()).min(1).describe("Node IDs to read (use the selection's ids to read the selection)"),
    depth: z
      .number()
      .int()
      .optional()
      .describe("How many levels of children to include; deeper levels become a childCount. Default: all"),
  },
  async ({ nodeIds, depth }) => {
    try {
      return text(await sendCommandToFigma("get_node_info", { nodeIds, depth }));
    } catch (error) {
      return errorText("Error getting node info", error);
    }
  }
);

server.tool(
  "export_node_as_image",
  "Export a node as an image. PNG/JPG come back as an image you can see; SVG comes back as markup.",
  {
    nodeId: z.string().describe("The ID of the node to export"),
    format: z.enum(["PNG", "JPG", "SVG"]).optional().describe("Export format (default PNG)"),
    scale: z.number().positive().optional().describe("Export scale for PNG/JPG (default 1)"),
  },
  async ({ nodeId, format, scale }) => {
    try {
      const result = (await sendCommandToFigma("export_node_as_image", {
        nodeId,
        format: format || "PNG",
        scale: scale || 1,
      })) as { base64: string; mimeType: string };
      if (result.mimeType === "image/svg+xml") {
        return text(Buffer.from(result.base64, "base64").toString("utf8"));
      }
      return { content: [{ type: "image" as const, data: result.base64, mimeType: result.mimeType }] };
    } catch (error) {
      return errorText("Error exporting node", error);
    }
  }
);

server.tool(
  "set_image_fill",
  "Fill a node with an image from a local file path, a URL, or base64 data (replaces the node's fills). The server reads the file or URL, so the image bytes never pass through your context.",
  {
    nodeId: z.string().describe("The ID of the node to fill"),
    imagePath: z.string().optional().describe("Absolute path to a local image file (preferred)"),
    imageUrl: z.string().optional().describe("Image URL, fetched by the MCP server"),
    imageBase64: z
      .string()
      .optional()
      .describe("Base64 image data, with or without a data: URI prefix (only when the image exists nowhere else)"),
    scaleMode: z.enum(["FILL", "FIT", "CROP", "TILE"]).optional().describe("How the image fills the node (default FILL)"),
  },
  async ({ nodeId, imagePath, imageUrl, imageBase64, scaleMode }) => {
    try {
      const sources = [imagePath, imageUrl, imageBase64].filter((source) => source);
      if (sources.length !== 1) {
        throw new Error("Provide exactly one of imagePath, imageUrl or imageBase64");
      }

      let base64Data: string;
      if (imagePath) {
        base64Data = (await readFile(imagePath)).toString("base64");
      } else if (imageUrl) {
        const response = await fetch(imageUrl);
        if (!response.ok) throw new Error(`Failed to fetch image URL (HTTP ${response.status})`);
        base64Data = Buffer.from(await response.arrayBuffer()).toString("base64");
      } else {
        base64Data = imageBase64!.replace(/^data:[^;,]+;base64,/, "");
      }

      // Stay well under the relay's default 16MB frame limit
      if (base64Data.length > 12 * 1024 * 1024) {
        throw new Error("Image is too large to send over the relay (~9MB binary max); downscale it first");
      }

      const result = (await sendCommandToFigma("set_image_fill", {
        nodeId,
        imageBase64: base64Data,
        scaleMode: scaleMode || "FILL",
      })) as { name: string; imageHash: string; width?: number; height?: number };
      const size = result.width ? ` (${result.width}x${result.height})` : "";
      return text(`Filled "${result.name}" with image${size}, scaleMode ${scaleMode || "FILL"}, imageHash ${result.imageHash}`);
    } catch (error) {
      return errorText("Error setting image fill", error);
    }
  }
);

// ---------------------------------------------------------------------
// Relay connection
// ---------------------------------------------------------------------

function connectToFigma(port: number = 3055) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    logger.info("Already connected to Figma");
    return;
  }

  const wsUrl = serverUrl === "localhost" ? `${WS_URL}:${port}` : WS_URL;
  logger.info(`Connecting to Figma socket server at ${wsUrl}...`);
  ws = new WebSocket(wsUrl);

  ws.on("open", () => {
    logger.info("Connected to Figma socket server");
    currentChannel = null;
  });

  ws.on("message", (data: any) => {
    try {
      const json = JSON.parse(data);

      // Progress from a long-running command: restart its timeout
      if (json.type === "progress_update") {
        const progressData = json.message.data as CommandProgressUpdate;
        const requestId = json.id || "";
        const request = pendingRequests.get(requestId);
        if (request) {
          clearTimeout(request.timeout);
          request.timeout = setTimeout(() => {
            if (pendingRequests.has(requestId)) {
              logger.error(`Request ${requestId} timed out after ${request.timeoutMs / 1000}s without progress`);
              pendingRequests.delete(requestId);
              request.reject(new Error("Request to Figma timed out"));
            }
          }, request.timeoutMs);
          logger.info(`Progress ${progressData.commandType}: ${progressData.progress}% - ${progressData.message}`);
        }
        return;
      }

      // Response to a request (errors arrive as { error, result: {} })
      const response = json.message;
      const request = response && response.id ? pendingRequests.get(response.id) : undefined;
      if (request && ("result" in response || "error" in response)) {
        clearTimeout(request.timeout);
        pendingRequests.delete(response.id);
        if (response.error) {
          logger.error(`Error from Figma: ${response.error}`);
          request.reject(new Error(response.error));
        } else {
          request.resolve(response.result);
        }
      } else {
        logger.debug(`Relay message: ${JSON.stringify(response)}`);
      }
    } catch (error) {
      logger.error(`Error parsing message: ${error instanceof Error ? error.message : String(error)}`);
    }
  });

  ws.on("error", (error) => {
    logger.error(`Socket error: ${error}`);
  });

  ws.on("close", () => {
    logger.info("Disconnected from Figma socket server");
    ws = null;
    for (const [id, request] of pendingRequests.entries()) {
      clearTimeout(request.timeout);
      request.reject(new Error("Connection closed"));
      pendingRequests.delete(id);
    }
    logger.info("Attempting to reconnect in 2 seconds...");
    setTimeout(() => connectToFigma(port), 2000);
  });
}

async function joinChannel(channelName: string): Promise<void> {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    throw new Error("Not connected to Figma");
  }
  await sendCommandToFigma("join", { channel: channelName });
  currentChannel = channelName;
  logger.info(`Joined channel: ${channelName}`);
}

function sendCommandToFigma(
  command: FigmaCommand,
  params: Record<string, unknown> = {},
  timeoutMs: number = DEFAULT_TIMEOUT_MS
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectToFigma();
      reject(new Error("Not connected to Figma. Attempting to connect..."));
      return;
    }
    if (command !== "join" && !currentChannel) {
      reject(new Error("Must join a channel before sending commands"));
      return;
    }

    const id = crypto.randomUUID();
    const request = {
      id,
      type: command === "join" ? "join" : "message",
      channel: command === "join" ? params.channel : currentChannel,
      message: {
        id,
        command,
        params: { ...params, commandId: id },
      },
    };

    const timeout = setTimeout(() => {
      if (pendingRequests.has(id)) {
        pendingRequests.delete(id);
        logger.error(`Request ${id} to Figma timed out after ${timeoutMs / 1000} seconds`);
        reject(new Error("Request to Figma timed out"));
      }
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timeout, timeoutMs });

    logger.info(`Sending command to Figma: ${command}`);
    ws.send(JSON.stringify(request));
  });
}

// ---------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------

async function main() {
  connectToFigma();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("FigmaMCP server running on stdio");
}

main().catch((error) => {
  logger.error(`Error starting FigmaMCP server: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
