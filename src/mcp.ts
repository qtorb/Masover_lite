import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import * as z from "zod";
import type { FitxaConfig } from "./config.js";
import type { Store } from "./store.js";
import { SERVER_INSTRUCTIONS, SERVER_NAME, TOOL_DESCRIPTIONS } from "./texts.js";

const SHEET_SCHEMA = z.object({
  goal: z.string().max(200).optional(),
  now: z.string().max(600).optional(),
  decisions: z
    .array(
      z.object({
        id: z.string().regex(/^[DPL]\d{1,4}$/).optional(),
        text: z.string().min(1).max(200),
        by: z.string().max(60).optional(),
        date: z.string().max(40).optional()
      })
    )
    .max(20)
    .optional(),
  pending: z
    .array(
      z.object({
        id: z.string().regex(/^[DPL]\d{1,4}$/).optional(),
        what: z.string().min(1).max(200),
        for: z.string().max(60).optional(),
        by: z.string().max(60).optional()
      })
    )
    .max(10)
    .optional(),
  deliverables: z
    .array(
      z.object({
        id: z.string().regex(/^[DPL]\d{1,4}$/).optional(),
        label: z.string().min(1).max(100),
        url: z.string().min(1).max(300).startsWith("https://")
      })
    )
    .max(10)
    .optional(),
  handoff: z.string().max(3000).optional()
});

export function resultToMcp(res: { code: string; payload: unknown }) {
  const p = (res.payload ?? {}) as { text?: string; data?: unknown };
  const text =
    p.text ??
    (typeof p.data === "string" ? p.data : JSON.stringify(p.data ?? p, null, 2));
  return {
    content: [{ type: "text" as const, text }],
    isError: res.code !== "ok"
  };
}

export function createMcpServer(store: Store, cfg: FitxaConfig, author: string): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: "0.1.0" },
    { instructions: SERVER_INSTRUCTIONS }
  );

  const o = () => ({ author });

  server.registerTool(
    "read_project",
    {
      title: "read_project",
      description: TOOL_DESCRIPTIONS.read_project,
      inputSchema: {
        project: z.string().min(1).max(80).optional(),
        history: z.boolean().optional()
      }
    },
    async (args: { project?: string; history?: boolean }) => {
      if (!store.checkRate(author)) {
        store.logCall(o(), "read_project", "E_RATE");
        return rateError();
      }
      return resultToMcp(store.readProject({ project: args.project, history: args.history }, o()));
    }
  );

  server.registerTool(
    "save_project",
    {
      title: "save_project",
      description: TOOL_DESCRIPTIONS.save_project,
      inputSchema: {
        project: z.string().min(1).max(80),
        base_version: z.number().int(),
        sheet: SHEET_SCHEMA,
        remove: z.array(z.string().regex(/^[DPL]\d{1,4}$/)).max(200).optional()
      }
    },
    async (args: { project: string; base_version: number; sheet: unknown; remove?: string[] }) => {
      if (!store.checkRate(author)) {
        store.logCall({ ...o(), project: args.project }, "save_project", "E_RATE");
        return rateError();
      }
      return resultToMcp(
        store.saveProject(
          {
            project: args.project,
            base_version: args.base_version,
            sheet: args.sheet,
            remove: args.remove
          },
          o()
        )
      );
    }
  );

  server.registerTool(
    "create_project",
    {
      title: "create_project",
      description: TOOL_DESCRIPTIONS.create_project,
      inputSchema: {
        name: z.string().min(1).max(60),
        context: z.string().max(3000).optional()
      }
    },
    async (args: { name: string; context?: string }) => {
      if (!store.checkRate(author)) {
        store.logCall(o(), "create_project", "E_RATE");
        return rateError();
      }
      return resultToMcp(store.createProject({ name: args.name, context: args.context }, o()));
    }
  );

  server.registerTool(
    "set_context",
    {
      title: "set_context",
      description: TOOL_DESCRIPTIONS.set_context,
      inputSchema: {
        project: z.string().min(1).max(80),
        base_context_version: z.number().int(),
        context: z.string().max(3000)
      }
    },
    async (args: { project: string; base_context_version: number; context: string }) => {
      if (!store.checkRate(author)) {
        store.logCall({ ...o(), project: args.project }, "set_context", "E_RATE");
        return rateError();
      }
      return resultToMcp(
        store.setContext(
          { project: args.project, base_context_version: args.base_context_version, context: args.context },
          o()
        )
      );
    }
  );

  server.registerTool(
    "restore_version",
    {
      title: "restore_version",
      description: TOOL_DESCRIPTIONS.restore_version,
      inputSchema: {
        project: z.string().min(1).max(80),
        version: z.number().int(),
        base_version: z.number().int()
      }
    },
    async (args: { project: string; version: number; base_version: number }) => {
      if (!store.checkRate(author)) {
        store.logCall({ ...o(), project: args.project }, "restore_version", "E_RATE");
        return rateError();
      }
      return resultToMcp(
        store.restoreVersion(
          { project: args.project, version: args.version, base_version: args.base_version },
          o()
        )
      );
    }
  );

  void cfg;
  return server;
}

function rateError() {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: "E_RATE", message: "Too many calls. Try again in a few minutes." })
      }
    ],
    isError: true
  };
}

export class SessionRegistry {
  private sessions = new Map<string, { transport: StreamableHTTPServerTransport; author: string }>();

  add(id: string, t: StreamableHTTPServerTransport, author: string): void {
    this.sessions.set(id, { transport: t, author });
    t.onclose = () => this.sessions.delete(id);
  }

  get(id: string | undefined): StreamableHTTPServerTransport | undefined {
    if (!id) return undefined;
    return this.sessions.get(id)?.transport;
  }

  // A6 (MQ1-2): the author a session was created with. Undefined if unknown session.
  authorOf(id: string | undefined): string | undefined {
    if (!id) return undefined;
    return this.sessions.get(id)?.author;
  }

  size(): number {
    return this.sessions.size;
  }

  newId(): string {
    return randomUUID();
  }
}
