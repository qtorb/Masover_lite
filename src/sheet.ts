
export interface DecisionIn {
  id?: unknown;
  text?: unknown;
  by?: unknown;
  date?: unknown;
}
export interface PendingIn {
  id?: unknown;
  what?: unknown;
  for?: unknown;
  by?: unknown;
}
export interface DeliverableIn {
  id?: unknown;
  label?: unknown;
  url?: unknown;
}
export interface SheetIn {
  goal?: unknown;
  now?: unknown;
  decisions?: unknown;
  pending?: unknown;
  deliverables?: unknown;
  handoff?: unknown;
}

export interface Decision {
  id: string;
  text: string;
  by: string;
  date: string;
}
export interface Pending {
  id: string;
  what: string;
  for: string;
  by: string;
}
export interface Deliverable {
  id: string;
  label: string;
  url: string;
}
export interface Sheet {
  goal: string;
  now: string;
  decisions: Decision[];
  pending: Pending[];
  deliverables: Deliverable[];
  handoff: string;
}

export const LIMITS = {
  projectIdMin: 3,
  projectIdMax: 40,
  nameMax: 60,
  contextMax: 3000,
  goalMax: 200,
  nowMax: 600,
  decisionTextMax: 200,
  decisionByMax: 60,
  decisionsMax: 20,
  pendingWhatMax: 200,
  pendingForMax: 60,
  pendingByMax: 60,
  pendingMax: 10,
  deliverableLabelMax: 100,
  deliverableUrlMax: 300,
  deliverablesMax: 10,
  handoffMax: 3000,
  removeIdMax: 4
} as const;

export function slugProjectId(name: string): string {
  const base = name
    .toLowerCase() // lowercase
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // accents removed
    .replace(/\s/g, "-") // every space becomes a hyphen
    .replace(/[^a-z0-9-]/g, "") // other characters dropped
    .replace(/-{2,}/g, "-") // collapse runs of hyphens (id charset: letters, digits, hyphens)
    .replace(/^-+|-+$/g, "");
  return base.slice(0, LIMITS.projectIdMax);
}

export function isValidProjectId(id: string): boolean {
  return (
    typeof id === "string" &&
    /^[a-z0-9]+$|^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(id) === true &&
    /^[a-z0-9-]+$/.test(id) &&
    !id.startsWith("-") &&
    !id.endsWith("-") &&
    id.length >= LIMITS.projectIdMin &&
    id.length <= LIMITS.projectIdMax
  );
}

function isStr(v: unknown): v is string {
  return typeof v === "string";
}

function checkStr(
  v: unknown,
  field: string,
  max: number,
  required: boolean
): string | null {
  if (v === undefined || v === null) return required ? `${field} must be a string up to ${max}` : "";
  if (!isStr(v)) return `${field} must be a string up to ${max}`;
  if (required && v.length < 1) return `${field} must be a string up to ${max}`;
  if (Array.from(v).length > max) return `${field} must be a string up to ${max}`;
  return null;
}

/** Shape + limits check (rule f of 5.4). Returns the first failing field, or null. */
export function shapeError(sheet: unknown): string | null {
  if (typeof sheet !== "object" || sheet === null || Array.isArray(sheet)) {
    return "sheet must be an object";
  }
  const s = sheet as Record<string, unknown>;
  const known = ["goal", "now", "decisions", "pending", "deliverables", "handoff"];
  for (const k of Object.keys(s)) {
    if (!known.includes(k)) return `unknown field ${k}`;
  }
  let e = checkStr(s.goal, "goal", LIMITS.goalMax, false);
  if (e) return e;
  e = checkStr(s.now, "now", LIMITS.nowMax, false);
  if (e) return e;
  e = checkStr(s.handoff, "handoff", LIMITS.handoffMax, false);
  if (e) return e;

  if (s.decisions !== undefined && !Array.isArray(s.decisions)) return "decisions must be an array";
  if (s.pending !== undefined && !Array.isArray(s.pending)) return "pending must be an array";
  if (s.deliverables !== undefined && !Array.isArray(s.deliverables))
    return "deliverables must be an array";

  const decisions = (s.decisions ?? []) as unknown[];
  const pending = (s.pending ?? []) as unknown[];
  const deliverables = (s.deliverables ?? []) as unknown[];

  if (decisions.length > LIMITS.decisionsMax) return `decisions must have at most ${LIMITS.decisionsMax} items`;
  if (pending.length > LIMITS.pendingMax) return `pending must have at most ${LIMITS.pendingMax} items`;
  if (deliverables.length > LIMITS.deliverablesMax)
    return `deliverables must have at most ${LIMITS.deliverablesMax} items`;

  for (const dRaw of decisions) {
    if (typeof dRaw !== "object" || dRaw === null || Array.isArray(dRaw)) return "each decision must be an object";
    const d = dRaw as Record<string, unknown>;
    for (const k of Object.keys(d)) {
      if (!["id", "text", "by", "date"].includes(k)) return `unknown field decisions.${k}`;
    }
    e = checkStr(d.text, "decision.text", LIMITS.decisionTextMax, true);
    if (e) return e;
    e = checkStr(d.by, "decision.by", LIMITS.decisionByMax, false);
    if (e) return e;
    if (d.id !== undefined && !(isStr(d.id) && /^[DPL]\d{1,4}$/.test(d.id)))
      return "decision.id must be a Fitxa id like D1";
  }

  for (const pRaw of pending) {
    if (typeof pRaw !== "object" || pRaw === null || Array.isArray(pRaw)) return "each pending item must be an object";
    const p = pRaw as Record<string, unknown>;
    for (const k of Object.keys(p)) {
      if (!["id", "what", "for", "by"].includes(k)) return `unknown field pending.${k}`;
    }
    e = checkStr(p.what, "pending.what", LIMITS.pendingWhatMax, true);
    if (e) return e;
    e = checkStr(p.for, "pending.for", LIMITS.pendingForMax, false);
    if (e) return e;
    e = checkStr(p.by, "pending.by", LIMITS.pendingByMax, false);
    if (e) return e;
    if (p.id !== undefined && !(isStr(p.id) && /^[DPL]\d{1,4}$/.test(p.id)))
      return "pending.id must be a Fitxa id like P1";
  }

  for (const lRaw of deliverables) {
    if (typeof lRaw !== "object" || lRaw === null || Array.isArray(lRaw))
      return "each deliverable must be an object";
    const l = lRaw as Record<string, unknown>;
    for (const k of Object.keys(l)) {
      if (!["id", "label", "url"].includes(k)) return `unknown field deliverables.${k}`;
    }
    e = checkStr(l.label, "deliverable.label", LIMITS.deliverableLabelMax, true);
    if (e) return e;
    if (!isStr(l.url) || l.url.length < 1) return "deliverable.url must be an https URL up to 300";
    if (!l.url.startsWith("https://")) return "deliverable.url must be an https URL up to 300";
    if (Array.from(l.url).length > LIMITS.deliverableUrlMax)
      return "deliverable.url must be an https URL up to 300";
    if (l.id !== undefined && !(isStr(l.id) && /^[DPL]\d{1,4}$/.test(l.id)))
      return "deliverable.id must be a Fitxa id like L1";
  }

  return null;
}

/** Validate the optional remove list. Returns an error string or null. */
export function removeShapeError(remove: unknown): string | null {
  if (remove === undefined || remove === null) return null;
  if (!Array.isArray(remove)) return "remove must be an array of ids";
  for (const r of remove) {
    if (!(isStr(r) && /^[DPL]\d{1,4}$/.test(r))) return "remove must be an array of ids";
  }
  if (remove.length > 200) return "remove must be an array of ids";
  return null;
}

interface Counters {
  d: number;
  p: number;
  l: number;
}

/** Fitxa-assigned ids come from per-project, only-ever-increasing counters (A4). */
export interface IdCounters {
  next_d: number;
  next_p: number;
  next_l: number;
}

function nextId(prefix: "D" | "P" | "L", counters: Counters): string {
  const key = prefix.toLowerCase() as keyof Counters;
  const id = `${prefix}${counters[key]}`;
  counters[key] += 1;
  return id;
}

/** decision.date is set by Fitxa (UTC day), never taken from the model. */
export function fitxaDate(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export interface NormaliseResult {
  sheet: Sheet;
  /** existing ids that are neither kept in the new sheet nor listed in remove */
  dropped: string[];
  /** ids actually removed because they were listed in remove */
  removedKept: string[];
  /** id of an existing decision whose text changed */
  changedDecisionId: string | null;
  /** counters after this normalisation (A4: only ever increasing) */
  counters: IdCounters;
}

/**
 * Merge current sheet + incoming sheet according to 5.3/5.4:
 *  - every existing item id must survive (kept, edited where allowed, or listed in remove)
 *  - decision texts are immutable
 *  - new items come without id; Fitxa assigns them from per-project counters that
 *    never go back and are never reused (A4), even inside one save
 */
export function normaliseSheet(
  current: Sheet,
  incoming: unknown,
  remove: unknown,
  nowMs: number,
  countersIn?: IdCounters
): NormaliseResult {
  const s = (incoming ?? {}) as Record<string, unknown>;
  const removed = new Set(isStrArr(remove) ? remove : []);

  const dropped: string[] = [];
  const removedKept: string[] = [];
  let changedDecisionId: string | null = null;

  // A4: ids come only from the stored, only-ever-increasing per-project counters.
  const counters: Counters = {
    d: Math.max(1, countersIn?.next_d ?? 1),
    p: Math.max(1, countersIn?.next_p ?? 1),
    l: Math.max(1, countersIn?.next_l ?? 1)
  };

  const keepDecision = new Map(current.decisions.map((d) => [d.id, d]));
  const outDecisions: Decision[] = [];
  const seenIds = new Set<string>();
  for (const raw of (s.decisions ?? []) as DecisionIn[]) {
    const id = raw?.id;
    if (isStr(id) && keepDecision.has(id)) {
      if (seenIds.has(id)) continue; // duplicate reference to an existing item: keep the first
      const old = keepDecision.get(id)!;
      seenIds.add(id);
      if ((raw.text ?? old.text) !== old.text) {
        if (!changedDecisionId) changedDecisionId = id;
      } else {
        outDecisions.push({ id, text: old.text, by: isStr(raw.by) ? raw.by : old.by, date: old.date });
      }
    } else {
      const nid = nextId("D", counters);
      outDecisions.push({
        id: nid,
        text: String(raw?.text ?? ""),
        by: isStr(raw?.by) ? raw.by : "",
        date: fitxaDate(nowMs)
      });
    }
  }
  for (const old of current.decisions) {
    if (!seenIds.has(old.id)) {
      if (removed.has(old.id)) removedKept.push(old.id);
      else dropped.push(old.id);
    }
  }

  const keepPending = new Map(current.pending.map((x) => [x.id, x]));
  const outPending: Pending[] = [];
  const seenP = new Set<string>();
  for (const raw of (s.pending ?? []) as PendingIn[]) {
    const id = raw?.id;
    if (isStr(id) && keepPending.has(id)) {
      if (seenP.has(id)) continue; // duplicate reference: keep the first
      const old = keepPending.get(id)!;
      seenP.add(id);
      outPending.push({
        id,
        what: isStr(raw.what) ? raw.what : old.what,
        for: isStr(raw.for) ? raw.for : old.for,
        by: isStr(raw.by) ? raw.by : old.by
      });
    } else {
      outPending.push({
        id: nextId("P", counters),
        what: String(raw?.what ?? ""),
        for: isStr(raw?.for) ? raw.for ?? "" : "",
        by: isStr(raw?.by) ? raw.by : ""
      });
    }
  }
  for (const old of current.pending) {
    if (!seenP.has(old.id)) {
      if (removed.has(old.id)) removedKept.push(old.id);
      else dropped.push(old.id);
    }
  }

  const keepDeliv = new Map(current.deliverables.map((x) => [x.id, x]));
  const outDeliv: Deliverable[] = [];
  const seenL = new Set<string>();
  for (const raw of (s.deliverables ?? []) as DeliverableIn[]) {
    const id = raw?.id;
    if (isStr(id) && keepDeliv.has(id)) {
      if (seenL.has(id)) continue; // duplicate reference: keep the first
      seenL.add(id);
      const old = keepDeliv.get(id)!;
      outDeliv.push({
        id,
        label: isStr(raw.label) ? raw.label : old.label,
        url: isStr(raw.url) ? raw.url : old.url
      });
    } else {
      outDeliv.push({
        id: nextId("L", counters),
        label: String(raw?.label ?? ""),
        url: isStr(raw?.url) ? raw.url : ""
      });
    }
  }
  for (const old of current.deliverables) {
    if (!seenL.has(old.id)) {
      if (removed.has(old.id)) removedKept.push(old.id);
      else dropped.push(old.id);
    }
  }

  const sheet: Sheet = {
    goal: isStr(s.goal) ? s.goal : "",
    now: isStr(s.now) ? s.now : "",
    decisions: outDecisions,
    pending: outPending,
    deliverables: outDeliv,
    handoff: isStr(s.handoff) ? s.handoff : ""
  };
  return {
    sheet,
    dropped,
    removedKept,
    changedDecisionId,
    counters: { next_d: counters.d, next_p: counters.p, next_l: counters.l }
  };
}

function isStrArr(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

export function emptySheet(): Sheet {
  return { goal: "", now: "", decisions: [], pending: [], deliverables: [], handoff: "" };
}
