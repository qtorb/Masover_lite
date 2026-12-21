import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { loadConfig } from "../src/config.js";
import type { Mailer } from "../src/mailer.js";

export interface TestCtx {
  store: Store;
  cfg: ReturnType<typeof loadConfig>;
  mailer: Mailer & { sent: Array<{ email: string; code: string }> };
  dir: string;
  cleanup(): void;
}

export const OWNER = "owner@example.test";

export function makeCtx(envOver: Record<string, string> = {}): TestCtx {
  const dir = mkdtempSync(join(tmpdir(), "fitxa-test-"));
  const store = new Store(join(dir, "fitxa.db"));
  const cfg = loadConfig({
    OWNER_EMAIL: OWNER,
    FITXA_BASE_URL: "http://127.0.0.1",
    ...envOver
  });
  const sent: Array<{ email: string; code: string }> = [];
  const mailer = {
    sent,
    async sendCode(email: string, code: string) {
      sent.push({ email, code });
    }
  };
  return {
    store,
    cfg,
    mailer,
    dir,
    cleanup() {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

export const CLAUDE_REDS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
export const GROK_REDS = ["https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"];

/** Direct tool access with an author that stands for the connection (5.2). */
export function tools(store: Store, author: string) {
  return {
    read: (args?: { project?: string; history?: boolean }) =>
      store.readProject(args ?? {}, { author }),
    save: (project: string, base_version: number, sheet: unknown, remove?: string[]) =>
      store.saveProject({ project, base_version, sheet, remove }, { author }),
    create: (name: string, context?: string) =>
      store.createProject({ name, context }, { author }),
    setContext: (project: string, base_context_version: number, context: string) =>
      store.setContext({ project, base_context_version, context }, { author }),
    restore: (project: string, version: number, base_version: number) =>
      store.restoreVersion({ project, version, base_version }, { author })
  };
}

/** Create a project and return its Fitxa id (slug of the name). */
export function seedProject(store: Store, name: string): string {
  const t = tools(store, "Claude");
  const r = t.create(name);
  const id = (r.payload as { data?: { id?: string } }).data?.id;
  if (!id) throw new Error("seed failed");
  return id;
}

export function setSavedAt(store: Store, projectId: string, savedAtMs: number): void {
  (store as unknown as { db: import("better-sqlite3").Database }).db
    .prepare("UPDATE projects SET saved_at = ? WHERE id = ?")
    .run(savedAtMs, projectId);
}

export function setReadAt(store: Store, author: string, projectId: string, readAtMs: number): void {
  (store as unknown as { db: import("better-sqlite3").Database }).db
    .prepare("UPDATE reads SET read_at = ? WHERE author = ? AND project_id = ?")
    .run(readAtMs, author, projectId);
}
