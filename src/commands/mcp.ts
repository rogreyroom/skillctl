import path from "node:path";
import pc from "picocolors";
import { isOfflineMode } from "../library.js";
import { startMcpStdioServer } from "../mcp/server.js";
import { sanitizeTerminalText } from "../ui.js";

export const MCP_CLIENTS = [
  "claude",
  "cursor",
  "codex",
  "windsurf",
  "gemini",
  "vscode",
  "opencode",
  "cline",
] as const;
export type McpClient = (typeof MCP_CLIENTS)[number];

export function isValidMcpClient(val: string): val is McpClient {
  return (MCP_CLIENTS as readonly string[]).includes(val);
}

export function buildMcpClientConfig(opts: {
  client?: McpClient;
  dir?: string;
  offline?: boolean;
  noPrivate?: boolean;
}): {
  client: string;
  format: "json" | "toml";
  targetHint: string;
  content: string;
} {
  const args = ["mcp"];
  if (opts.dir) {
    args.push("--dir", path.resolve(opts.dir));
  }
  if (opts.offline) {
    args.push("--offline");
  }
  if (opts.noPrivate) {
    args.push("--no-private");
  }

  const client = opts.client ?? "generic";

  if (client === "codex") {
    const escapedArgs = args.map((a) => JSON.stringify(a)).join(", ");
    return {
      client,
      format: "toml",
      targetHint: "~/.codex/config.toml",
      content: [
        "[mcp_servers.skillctl]",
        'command = "skillctl"',
        `args = [${escapedArgs}]`,
        "",
      ].join("\n"),
    };
  }

  if (client === "vscode") {
    const vscodeObj = {
      servers: {
        skillctl: {
          type: "stdio",
          command: "skillctl",
          args,
        },
      },
    };
    return {
      client,
      format: "json",
      targetHint: ".vscode/mcp.json",
      content: JSON.stringify(vscodeObj, null, 2) + "\n",
    };
  }

  if (client === "opencode") {
    const opencodeObj = {
      mcp: {
        skillctl: {
          type: "local",
          command: ["skillctl", ...args],
          enabled: true,
        },
      },
    };
    return {
      client,
      format: "json",
      targetHint: "~/.config/opencode/opencode.json (or opencode.json)",
      content: JSON.stringify(opencodeObj, null, 2) + "\n",
    };
  }

  const targetHintByClient: Record<string, string> = {
    claude: "~/.claude.json (or .mcp.json)",
    cursor: "~/.cursor/mcp.json (or .cursor/mcp.json)",
    windsurf: "~/.codeium/windsurf/mcp_config.json",
    gemini: "~/.gemini/settings.json",
    cline: "cline_mcp_settings.json",
    generic: "MCP client config (mcpServers)",
  };

  const jsonObj = {
    mcpServers: {
      skillctl: {
        command: "skillctl",
        args,
      },
    },
  };

  return {
    client,
    format: "json",
    targetHint: targetHintByClient[client] ?? targetHintByClient.generic!,
    content: JSON.stringify(jsonObj, null, 2) + "\n",
  };
}

export async function runMcpCommand(
  options: {
    dir?: string;
    offline?: boolean;
    private?: boolean; // Commander --no-private sets private: false
  } = {},
): Promise<void> {
  const offline = isOfflineMode(options.offline);
  await startMcpStdioServer({
    ...(options.dir ? { defaultProjectDir: path.resolve(options.dir) } : {}),
    offline,
    noPrivate: options.private === false,
  });
}

export async function runMcpConfigCommand(
  options: {
    client?: string;
    dir?: string;
    offline?: boolean;
    private?: boolean;
  } = {},
): Promise<void> {
  let client: McpClient | undefined;
  if (options.client !== undefined) {
    const normalized = options.client.trim().toLowerCase();
    if (!isValidMcpClient(normalized)) {
      console.error(
        pc.red(
          `Unsupported MCP client "${sanitizeTerminalText(options.client)}". Supported clients: ${MCP_CLIENTS.join(", ")}.`,
        ),
      );
      process.exitCode = 1;
      return;
    }
    client = normalized;
  }

  const rendered = buildMcpClientConfig({
    client,
    dir: options.dir,
    offline: options.offline,
    noPrivate: options.private === false,
  });
  process.stdout.write(rendered.content);
}
