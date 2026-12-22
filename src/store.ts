import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import {
  emptySheet,
  isValidProjectId,
  normaliseSheet,
  removeShapeError,
  shapeError,
  slugProjectId,
  type Sheet
} from "./sheet.js";
import { ERRORS, headerLine, MARKER_END, MARKER_START } from "./texts.js";

export const HISTORY_KEEP = 20;
export const READ_WINDOW_MS = 60 * 60 * 1000;
export const RATE_LIMIT_CALLS = 300;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
export const CODE_EMAIL_LIMIT = 5;
export const CODE_EMAIL_WINDOW_MS = 60 * 60 * 1000;

export interface ProjectRow {
  id: string;
  name: string;
  context: string;
  context_version: number;
  sheet: Sheet;
  version: number;
  saved_by: string | null;
  saved_at: number | null;
  next_d: number;
  next_p: number;
  next_l: number;
}

export interface ToolResult {
  code: "ok" | keyof typeof ERRORS;
  payload: unknown;
}

interface CallOpts {
  author: string;
  project?: string;
}

function jparse<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class Store {
  private db: Database.Database;

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        context TEXT NOT NULL DEFAULT '',
        context_version INTEGER NOT NULL DEFAULT 1,
        sheet TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        saved_by TEXT,
        saved_at INTEGER,
        next_d INTEGER NOT NULL DEFAULT 1,
        next_p INTEGER NOT NULL DEFAULT 1,
        next_l INTEGER NOT NULL DEFAULT 1
      );
    `);
    // A4: per-project id counters, only ever increasing. Add them to databases
    // created before MQ1-2 (older rows start above any id already in the sheet).
    for (const col of ["next_d", "next_p", "next_l"] as const) {
      const info = this.db.prepare("PRAGMA table_info(projects)").all() as Array<{ name: string }>;
      if (!info.some((c) => c.name === col)) {
        this.db.exec("ALTER TABLE projects ADD COLUMN " + col + " INTEGER NOT NULL DEFAULT 1");
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS history (
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        sheet TEXT NOT NULL,
        saved_by TEXT NOT NULL,
        saved_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_history_project ON history(project_id, version);
      CREATE TABLE IF NOT EXISTS calls (
        ts INTEGER NOT NULL,
        author TEXT NOT NULL,
        tool TEXT NOT NULL,
        project_id TEXT NOT NULL,
        result TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS reads (
        author TEXT NOT NULL,
        project_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        read_at INTEGER NOT NULL,
        PRIMARY KEY (author, project_id)
      );
      CREATE TABLE IF NOT EXISTS clients (
        client_id TEXT PRIMARY KEY,
        author TEXT NOT NULL,
        redirect_uris TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS codes (
        email TEXT NOT NULL,
        code_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS code_emails (
        email TEXT NOT NULL,
        sent_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        client_id TEXT NOT NULL,
        author TEXT NOT NULL,
        scopes TEXT NOT NULL DEFAULT 'fitxa',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0,
        replaced_by TEXT
      );
      CREATE TABLE IF NOT EXISTS auth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        resource TEXT,
        state TEXT,
        author TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        consumed INTEGER NOT NULL DEFAULT 0
      );
    `);
    // A4: seed counters for rows migrated from a pre-MQ1-2 database.
    this.db.exec(`
      UPDATE projects SET next_d = MAX(next_d, COALESCE((
          SELECT MAX(CAST(substr(j.value->>'id', 2) AS INTEGER)) + 1
          FROM json_each(json_extract(projects.sheet, '$.decisions')) j
          WHERE j.value->>'id' LIKE 'D%'), 1));
      UPDATE projects SET next_p = MAX(next_p, COALESCE((
          SELECT MAX(CAST(substr(j.value->>'id', 2) AS INTEGER)) + 1
          FROM json_each(json_extract(projects.sheet, '$.pending')) j
          WHERE j.value->>'id' LIKE 'P%'), 1));
      UPDATE projects SET next_l = MAX(next_l, COALESCE((
          SELECT MAX(CAST(substr(j.value->>'id', 2) AS INTEGER)) + 1
          FROM json_each(json_extract(projects.sheet, '$.deliverables')) j
          WHERE j.value->>'id' LIKE 'L%'), 1));
    `);
  }

  // ---------- logging ----------

  logCall(opts: CallOpts, tool: string, result: string): void {
    // MQ1-2e: every real tool call is logged, including the ones refused with
    // E_RATE and read_project without a project (project id empty). Only the
    // extra "handoff" marker rows are not calls; checkRate excludes them.
    this.db
      .prepare(
        "INSERT INTO calls (ts, author, tool, project_id, result) VALUES (?, ?, ?, ?, ?)"
      )
      .run(Date.now(), opts.author, tool, opts.project ?? "", result);
  }

  // ---------- rate limit (per author, 300 calls / hour) ----------

  private static REAL_TOOLS = [
    "read_project",
    "save_project",
    "create_project",
    "set_context",
    "restore_version"
  ];

  checkRate(author: string): boolean {
    // MQ1-2e: count only real tool calls (any result, including E_RATE
    // refusals). Never count the "handoff" marker rows.
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM calls
         WHERE author = ? AND ts > ? AND tool IN (${Store.REAL_TOOLS.map(() => "?").join(",")})`
      )
      .get(author, Date.now() - RATE_WINDOW_MS, ...Store.REAL_TOOLS) as { n: number };
    return row.n < RATE_LIMIT_CALLS;
  }

  // ---------- projects ----------

  listProjects(): ProjectRow[] {
    const rows = this.db
      .prepare("SELECT * FROM projects ORDER BY COALESCE(saved_at, 0) DESC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.toProject(r));
  }

  getProject(id: string): ProjectRow | null {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return r ? this.toProject(r) : null;
  }

  private toProject(r: Record<string, unknown>): ProjectRow {
    return {
      id: String(r.id),
      name: String(r.name),
      context: String(r.context),
      context_version: Number(r.context_version),
      sheet: jparse<Sheet>(String(r.sheet), emptySheet()),
      version: Number(r.version),
      saved_by: r.saved_by === null || r.saved_by === undefined ? null : String(r.saved_by),
      saved_at: r.saved_at === null || r.saved_at === undefined ? null : Number(r.saved_at),
      next_d: Number(r.next_d ?? 1),
      next_p: Number(r.next_p ?? 1),
      next_l: Number(r.next_l ?? 1)
    };
  }

  private setRead(author: string, projectId: string, version: number): void {
    this.db
      .prepare(
        `INSERT INTO reads (author, project_id, version, read_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(author, project_id) DO UPDATE SET version = excluded.version, read_at = excluded.read_at`
      )
      .run(author, projectId, version, Date.now());
  }

  getRead(author: string, projectId: string): { version: number; read_at: number } | null {
    const r = this.db
      .prepare("SELECT version, read_at FROM reads WHERE author = ? AND project_id = ?")
      .get(author, projectId) as { version: number; read_at: number } | undefined;
    return r ?? null;
  }

  /** Test hook: move a recorded read in time (T4, T15). */
  setReadTime(author: string, projectId: string, readAtMs: number): void {
    this.db
      .prepare("UPDATE reads SET read_at = ? WHERE author = ? AND project_id = ?")
      .run(readAtMs, author, projectId);
  }

  /** Store a full copy of the given sheet in history under the given version (A5). */
  private insertHistory(projectId: string, version: number, sheet: Sheet, savedBy: string, savedAt: number): void {
    // One row per version: replace any earlier row for it so pruning never sees duplicates.
    this.db.prepare("DELETE FROM history WHERE project_id = ? AND version = ?").run(projectId, version);
    this.db
      .prepare(
        `INSERT INTO history (project_id, version, sheet, saved_by, saved_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(projectId, version, JSON.stringify(sheet), savedBy, savedAt);
  }


  /** Keep only the last HISTORY_KEEP versions of a project's history. */
  private pruneHistory(projectId: string): void {
    this.db
      .prepare(
        `DELETE FROM history WHERE project_id = ? AND version NOT IN (
           SELECT version FROM history WHERE project_id = ? ORDER BY version DESC LIMIT ?
         )`
      )
      .run(projectId, projectId, HISTORY_KEEP);
  }

  /**
   * A5: every version is stored in history with its own saved_by and saved_at,
   * written when that version was saved (the current version included).
   * Keeps the HISTORY_KEEP most recent versions including the current one.
   */
  private writeVersion(
    p: ProjectRow,
    sheet: Sheet,
    author: string,
    now = Date.now(),
    counters?: { next_d: number; next_p: number; next_l: number }
  ): void {
    const newVersion = p.version + 1;
    const tx = this.db.transaction(() => {
      if (p.saved_at !== null && p.saved_by !== null) {
        // the version being replaced keeps its original author and time
        this.insertHistory(p.id, p.version, p.sheet, p.saved_by, p.saved_at);
      } else {
        // never-saved v1 (creation): store the sheet exactly as it stands now
        this.insertHistory(p.id, p.version, p.sheet, p.saved_by ?? "Fitxa", now);
      }
      this.insertHistory(p.id, newVersion, sheet, author, now);
      this.pruneHistory(p.id);
      if (counters) {
        this.db
          .prepare(
            `UPDATE projects SET sheet = ?, version = ?, saved_by = ?, saved_at = ?,
             next_d = ?, next_p = ?, next_l = ? WHERE id = ?`
          )
          .run(JSON.stringify(sheet), newVersion, author, now, counters.next_d, counters.next_p, counters.next_l, p.id);
      } else {
        this.db
          .prepare(
            `UPDATE projects SET sheet = ?, version = ?, saved_by = ?, saved_at = ? WHERE id = ?`
          )
          .run(JSON.stringify(sheet), newVersion, author, now, p.id);
      }
    });
    tx();
  }

  // ---------- tools ----------

  readProject(args: { project?: string; history?: boolean }, o: CallOpts, now = Date.now()): ToolResult {
    const { project, history } = args;
    if (project === undefined || project === null || project === "") {
      // MQ1-2e: read_project without a project is a real call; log it with an
      // empty project id so the rate limit counts it.
      this.logCall({ ...o, project: "" }, "read_project", "ok");
      const projects = this.listProjects().map((p) => ({
        id: p.id,
        name: p.name,
        version: p.version,
        saved:
          p.saved_at === null
            ? "not saved yet"
            : `saved ${agoText(now - p.saved_at)} ago by ${p.saved_by}`
      }));
      return { code: "ok", payload: { projects, counters: this.counters7d(now) } };
    }
    const p = this.getProject(String(project));
    if (!p) {
      this.logCall({ ...o, project: String(project) }, "read_project", "E_NO_PROJECT");
      return { code: "E_NO_PROJECT", payload: { message: ERRORS.E_NO_PROJECT, projects: this.listProjects().map((x) => x.id) } };
    }
    this.setRead(o.author, p.id, p.version);
    this.logCall({ ...o, project: p.id }, "read_project", "ok");
    const body: Record<string, unknown> = {
      name: p.name,
      context: p.context,
      context_version: p.context_version,
      sheet: p.sheet,
      version: p.version
    };
    const histBody = history === true ? { ...body, history: this.keptVersions(p.id) } : body;
    const lines = [
      headerLine({
        // A2: pass the saved_at timestamp; headerLine computes Date.now() - saved_at.
        savedAgoMs: p.saved_at,
        savedBy: p.saved_by,
        version: p.version,
        now
      }),
      MARKER_START,
      JSON.stringify(histBody, null, 2),
      MARKER_END
    ];
    return { code: "ok", payload: { text: lines.join("\n"), data: histBody } };
  }

  /**
   * Versions kept in history (number, saved_by, saved_at). A5: the current version is
   * included — its row is materialised from the projects table so it always appears.
   */
  private keptVersions(projectId: string): Array<{ version: number; saved_by: string; saved_at: number }> {
    const rows = this.db
      .prepare(
        "SELECT version, saved_by, saved_at FROM history WHERE project_id = ? ORDER BY version ASC"
      )
      .all(projectId) as Array<{ version: number; saved_by: string; saved_at: number }>;
    const p = this.getProject(projectId);
    if (p && p.saved_at !== null && p.saved_by !== null && !rows.some((r) => r.version === p.version)) {
      rows.push({ version: p.version, saved_by: p.saved_by, saved_at: p.saved_at });
      rows.sort((a, b) => a.version - b.version);
    }
    return rows;
  }

  createProject(args: { name?: string; context?: string }, o: CallOpts): ToolResult {
    const name = String(args.name ?? "");
    if (name.length < 1 || Array.from(name).length > 60) {
      this.logCall(o, "create_project", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr("name") } };
    }
    const ctxIn = String(args.context ?? "");
    if (Array.from(ctxIn).length > 3000) {
      this.logCall(o, "create_project", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr("context") } };
    }
    const id = slugProjectId(name);
    if (!isValidProjectId(id)) {
      this.logCall(o, "create_project", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr("name") } };
    }
    if (this.getProject(id)) {
      this.logCall({ ...o, project: id }, "create_project", "E_EXISTS");
      return { code: "E_EXISTS", payload: { message: ERRORS.E_EXISTS.replace("{id}", id) } };
    }
    // A5: version 1 is recorded in history at creation, with its own author and time.
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO projects (id, name, context, context_version, sheet, version, saved_by, saved_at, next_d, next_p, next_l)
           VALUES (?, ?, ?, 1, ?, 1, NULL, NULL, 1, 1, 1)`
        )
        .run(id, name, ctxIn, JSON.stringify(emptySheet()));
      this.insertHistory(id, 1, emptySheet(), o.author, now);
      this.setRead(o.author, id, 1);
      this.logCall({ ...o, project: id }, "create_project", "ok");
    });
    tx();
    return {
      code: "ok",
      payload: {
        text: `Not saved yet · version 1.\n${MARKER_START}\n${JSON.stringify(
          { id, name, context: ctxIn, context_version: 1, sheet: emptySheet(), version: 1 },
          null,
          2
        )}\n${MARKER_END}`,
        data: { id, name, version: 1, context_version: 1 }
      }
    };
  }

  saveProject(
    args: { project?: string; base_version?: number; sheet?: unknown; remove?: unknown },
    o: CallOpts,
    now = Date.now()
  ): ToolResult {
    const pid = String(args.project ?? "");
    const p = this.getProject(pid);
    // a. project exists
    if (!p) {
      this.logCall({ ...o, project: pid }, "save_project", "E_NO_PROJECT");
      return {
        code: "E_NO_PROJECT",
        payload: { message: ERRORS.E_NO_PROJECT, projects: this.listProjects().map((x) => x.id) }
      };
    }
    // b. fresh read at current version
    const rd = this.getRead(o.author, p.id);
    if (!rd || rd.version !== p.version || now - rd.read_at > READ_WINDOW_MS) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_READ_FIRST");
      return { code: "E_READ_FIRST", payload: { message: ERRORS.E_READ_FIRST } };
    }
    // c. optimistic concurrency
    if (Number(args.base_version) !== p.version) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_VERSION");
      return {
        code: "E_VERSION",
        payload: { message: ERRORS.E_VERSION, version: p.version, sheet: p.sheet }
      };
    }
    // d/e/f (rule f is checked last, after the id rules, as in 5.4)
    const norm = normaliseSheet(p.sheet, args.sheet, args.remove, now, {
      next_d: p.next_d,
      next_p: p.next_p,
      next_l: p.next_l
    });
    if (norm.dropped.length > 0) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_DROPPED");
      return {
        code: "E_DROPPED",
        payload: { message: ERRORS.E_DROPPED.replace("{ids}", norm.dropped.join(", ")) }
      };
    }
    if (norm.changedDecisionId) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_DECISION_CHANGED");
      return {
        code: "E_DECISION_CHANGED",
        payload: { message: ERRORS.E_DECISION_CHANGED.replace("{id}", norm.changedDecisionId) }
      };
    }
    const shape = shapeError(args.sheet);
    if (shape) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr(shape) } };
    }
    const rmErr = removeShapeError(args.remove);
    if (rmErr) {
      this.logCall({ ...o, project: p.id }, "save_project", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr("remove") } };
    }
    // A3: handoff = save by author X where X read the current version before saving
    // and that version was saved by a different author Y (6.3). Computed BEFORE the write.
    if (this.isHandoff(p, o.author, rd)) {
      this.logCall({ ...o, project: p.id }, "handoff", "ok");
    }
    this.writeVersion(p, norm.sheet, o.author, now, norm.counters);
    const updated = this.getProject(p.id)!;
    this.setRead(o.author, p.id, updated.version);
    this.logCall({ ...o, project: p.id }, "save_project", "ok");
    return {
      code: "ok",
      payload: {
        text: `${headerLine({ savedAgoMs: updated.saved_at, savedBy: updated.saved_by, version: updated.version })}\n${MARKER_START}\n${JSON.stringify(
          { name: updated.name, context: updated.context, context_version: updated.context_version, sheet: updated.sheet, version: updated.version },
          null,
          2
        )}\n${MARKER_END}`,
        data: { version: updated.version, sheet: updated.sheet }
      }
    };
  }

  setContext(
    args: { project?: string; base_context_version?: number; context?: string },
    o: CallOpts
  ): ToolResult {
    const pid = String(args.project ?? "");
    const p = this.getProject(pid);
    if (!p) {
      this.logCall({ ...o, project: pid }, "set_context", "E_NO_PROJECT");
      return {
        code: "E_NO_PROJECT",
        payload: { message: ERRORS.E_NO_PROJECT, projects: this.listProjects().map((x) => x.id) }
      };
    }
    const ctx = String(args.context ?? "");
    if (Array.from(ctx).length > 3000) {
      this.logCall({ ...o, project: p.id }, "set_context", "E_SHAPE");
      return { code: "E_SHAPE", payload: { message: fieldErr("context") } };
    }
    const rd = this.getRead(o.author, p.id);
    if (!rd || Date.now() - rd.read_at > READ_WINDOW_MS) {
      this.logCall({ ...o, project: p.id }, "set_context", "E_READ_FIRST");
      return { code: "E_READ_FIRST", payload: { message: ERRORS.E_READ_FIRST } };
    }
    if (Number(args.base_context_version) !== p.context_version) {
      this.logCall({ ...o, project: p.id }, "set_context", "E_VERSION");
      return {
        code: "E_VERSION",
        payload: { message: ERRORS.E_VERSION, context_version: p.context_version }
      };
    }
    this.db
      .prepare("UPDATE projects SET context = ?, context_version = ? WHERE id = ?")
      .run(ctx, p.context_version + 1, p.id);
    this.logCall({ ...o, project: p.id }, "set_context", "ok");
    const updated = this.getProject(p.id)!;
    return {
      code: "ok",
      payload: {
        data: {
          context_version: updated.context_version,
          version: updated.version,
          sheet_unchanged: true
        }
      }
    };
  }

  restoreVersion(
    args: { project?: string; version?: number; base_version?: number },
    o: CallOpts
  ): ToolResult {
    const pid = String(args.project ?? "");
    const p = this.getProject(pid);
    if (!p) {
      this.logCall({ ...o, project: pid }, "restore_version", "E_NO_PROJECT");
      return {
        code: "E_NO_PROJECT",
        payload: { message: ERRORS.E_NO_PROJECT, projects: this.listProjects().map((x) => x.id) }
      };
    }
    const rd = this.getRead(o.author, p.id);
    if (!rd || rd.version !== p.version || Date.now() - rd.read_at > READ_WINDOW_MS) {
      this.logCall({ ...o, project: p.id }, "restore_version", "E_READ_FIRST");
      return { code: "E_READ_FIRST", payload: { message: ERRORS.E_READ_FIRST } };
    }
    if (Number(args.base_version) !== p.version) {
      this.logCall({ ...o, project: p.id }, "restore_version", "E_VERSION");
      return {
        code: "E_VERSION",
        payload: { message: ERRORS.E_VERSION, version: p.version, sheet: p.sheet }
      };
    }
    const target = Number(args.version);
    const row = this.db
      .prepare("SELECT sheet FROM history WHERE project_id = ? AND version = ?")
      .get(p.id, target) as { sheet: string } | undefined;
    if (!row) {
      this.logCall({ ...o, project: p.id }, "restore_version", "E_NO_VERSION");
      return {
        code: "E_NO_VERSION",
        payload: {
          message: ERRORS.E_NO_VERSION,
          kept_versions: this.keptVersions(p.id).map((v) => v.version)
        }
      };
    }
    const oldSheet = jparse<Sheet>(row.sheet, emptySheet());
    // A4: the restored items keep their original ids; counters only ever increase.
    const bumped = {
      next_d: Math.max(p.next_d, highestId(oldSheet.decisions.map((x) => x.id)) + 1),
      next_p: Math.max(p.next_p, highestId(oldSheet.pending.map((x) => x.id)) + 1),
      next_l: Math.max(p.next_l, highestId(oldSheet.deliverables.map((x) => x.id)) + 1)
    };
    this.writeVersion(p, oldSheet, o.author, Date.now(), bumped);
    const updated = this.getProject(p.id)!;
    this.setRead(o.author, p.id, updated.version);
    this.logCall({ ...o, project: p.id }, "restore_version", "ok");
    return {
      code: "ok",
      payload: {
        text: `${headerLine({ savedAgoMs: updated.saved_at, savedBy: updated.saved_by, version: updated.version })}\n${MARKER_START}\n${JSON.stringify(
          { name: updated.name, context: updated.context, context_version: updated.context_version, sheet: updated.sheet, version: updated.version },
          null,
          2
        )}\n${MARKER_END}`,
        data: { version: updated.version, sheet: updated.sheet }
      }
    };
  }

  // ---------- handoff detection (6.3) ----------

  /**
   * A3: True when this save continues another author's work: the author of the save (X)
   * read the current version before saving, and that current version was saved by a
   * different author (Y). Uses the projects row (the author of the version being
   * replaced), never a history row written after the save.
   */
  isHandoff(p: ProjectRow, author: string, rd: { version: number; read_at: number } | null): boolean {
    if (p.saved_by === null || p.saved_at === null) return false; // never saved yet
    if (rd === null) return false;
    if (rd.version !== p.version) return false; // X must have read that very version
    return p.saved_by !== author;
  }

  // ---------- counters (6.3) ----------

  counters7d(now = Date.now()): Record<string, number> {
    const since = now - 7 * 24 * 60 * 60 * 1000;
    const rows = this.db
      .prepare("SELECT tool, result, author, project_id, ts FROM calls WHERE ts > ?")
      .all(since) as Array<{ tool: string; result: string; author: string; project_id: string; ts: number }>;
    const out: Record<string, number> = {
      reads: 0,
      saves: 0,
      rejected_saves: 0,
      handoffs: 0
    };
    for (const r of rows) {
      // 6.3: reads count read_project WITH a project only (MQ1-2e check).
      if (r.tool === "read_project" && r.result === "ok" && r.project_id !== "") out.reads += 1;
      if (r.tool === "save_project" && r.result === "ok") out.saves += 1;
      // tool === "handoff" rows are the handoff counter only, never a save
      if (r.tool === "save_project" && r.result !== "ok") {
        out.rejected_saves += 1;
        out[`rejected_${r.result}`] = (out[`rejected_${r.result}`] ?? 0) + 1;
      }
    }
    const ho = this.db
      .prepare("SELECT COUNT(*) AS n FROM calls WHERE tool = 'handoff' AND result = 'ok' AND ts > ?")
      .get(since) as { n: number };
    out.handoffs = ho.n;
    return out;
  }

  // ---------- OAuth persistence ----------

  upsertClient(clientId: string, author: string, redirectUris: string[]): void {
    this.db
      .prepare(
        `INSERT INTO clients (client_id, author, redirect_uris, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(client_id) DO UPDATE SET redirect_uris = excluded.redirect_uris`
      )
      .run(clientId, author, JSON.stringify(redirectUris), Date.now());
  }

  getClient(clientId: string): { client_id: string; author: string; redirect_uris: string[] } | null {
    const r = this.db.prepare("SELECT * FROM clients WHERE client_id = ?").get(clientId) as
      | { client_id: string; author: string; redirect_uris: string }
      | undefined;
    if (!r) return null;
    return { client_id: r.client_id, author: r.author, redirect_uris: jparse<string[]>(r.redirect_uris, []) };
  }

  /** MQ1-3 2.2: true (and counted) if one more code email may go out this hour. */
  takeCodeEmailSlot(email: string): boolean {
    const now = Date.now();
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM code_emails WHERE sent_at <= ?").run(now - CODE_EMAIL_WINDOW_MS);
      const row = this.db
        .prepare("SELECT COUNT(*) AS n FROM code_emails WHERE email = ?")
        .get(email) as { n: number };
      if (row.n >= CODE_EMAIL_LIMIT) return false;
      this.db.prepare("INSERT INTO code_emails (email, sent_at) VALUES (?, ?)").run(email, now);
      return true;
    });
    return tx();
  }

  putCode(email: string, codeHash: string): void {
    this.db.prepare("DELETE FROM codes WHERE email = ?").run(email);
    this.db
      .prepare("INSERT INTO codes (email, code_hash, created_at, attempts) VALUES (?, ?, ?, 0)")
      .run(email, codeHash, Date.now());
  }

  getCode(email: string): { code_hash: string; created_at: number; attempts: number } | null {
    const r = this.db.prepare("SELECT * FROM codes WHERE email = ?").get(email) as
      | { code_hash: string; created_at: number; attempts: number }
      | undefined;
    return r ?? null;
  }

  bumpCodeAttempts(email: string): void {
    this.db.prepare("UPDATE codes SET attempts = attempts + 1 WHERE email = ?").run(email);
  }

  clearCode(email: string): void {
    this.db.prepare("DELETE FROM codes WHERE email = ?").run(email);
  }

  putAuthCode(hash: string, data: {
    clientId: string;
    codeChallenge: string;
    redirectUri: string;
    resource: string | null;
    state: string | null;
    author: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO auth_codes (code_hash, client_id, code_challenge, redirect_uri, resource, state, author, created_at, consumed)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
      )
      .run(hash, data.clientId, data.codeChallenge, data.redirectUri, data.resource, data.state, data.author, Date.now());
  }

  takeAuthCode(hash: string): {
    client_id: string;
    code_challenge: string;
    redirect_uri: string;
    resource: string | null;
    state: string | null;
    author: string;
    created_at: number;
    consumed: number;
  } | null {
    const r = this.db.prepare("SELECT * FROM auth_codes WHERE code_hash = ?").get(hash) as
      | {
          client_id: string;
          code_challenge: string;
          redirect_uri: string;
          resource: string | null;
          state: string | null;
          author: string;
          created_at: number;
          consumed: number;
        }
      | undefined;
    if (!r) return null;
    this.db.prepare("UPDATE auth_codes SET consumed = 1 WHERE code_hash = ?").run(hash);
    return r;
  }

  putToken(tokenHash: string, t: {
    kind: "access" | "refresh";
    clientId: string;
    author: string;
    ttlMs: number;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO tokens (token_hash, kind, client_id, author, scopes, created_at, expires_at, consumed, replaced_by)
         VALUES (?, ?, ?, ?, 'fitxa', ?, ?, 0, NULL)`
      )
      .run(tokenHash, t.kind, t.clientId, t.author, now, now + t.ttlMs);
  }

  getToken(tokenHash: string): {
    kind: string;
    client_id: string;
    author: string;
    scopes: string;
    expires_at: number;
    consumed: number;
  } | null {
    const r = this.db.prepare("SELECT * FROM tokens WHERE token_hash = ?").get(tokenHash) as
      | { kind: string; client_id: string; author: string; scopes: string; expires_at: number; consumed: number }
      | undefined;
    return r ?? null;
  }

  consumeRefresh(tokenHash: string, replacementHash: string): void {
    const tx = this.db.transaction(() => {
      this.db
        .prepare("UPDATE tokens SET consumed = 1, replaced_by = ? WHERE token_hash = ?")
        .run(replacementHash, tokenHash);
      // revoke outstanding access tokens minted from this refresh chain? Keep simple:
      // access tokens expire on their own (1 hour).
    });
    tx();
  }
}

function highestId(ids: string[]): number {
  let m = 0;
  for (const id of ids) {
    const n = Number(String(id).slice(1));
    if (Number.isFinite(n) && n > m) m = n;
  }
  return m;
}

function fieldErr(field: string): string {
  return ERRORS.E_SHAPE.replace("{field}", field);
}

export function agoText(ms: number): string {
  const totalMin = Math.floor(ms / 60000);
  const days = Math.floor(totalMin / (60 * 24));
  if (days >= 2) return `${days} days`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  if (hours >= 1) return `${hours} h ${min} min`;
  return `${min} min`;
}
