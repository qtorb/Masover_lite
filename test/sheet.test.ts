import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ERRORS, MARKER_START } from "../src/texts.js";
import type { TestCtx } from "./helpers.js";
import { makeCtx, seedProject, setReadAt, setSavedAt, tools } from "./helpers.js";

let ctx: TestCtx;
beforeEach(() => {
  ctx = makeCtx();
});
afterEach(() => ctx.cleanup());

const sheetWith = (over: Record<string, unknown> = {}) => ({
  goal: "build the thing",
  now: "step one",
  decisions: [{ text: "use sqlite", by: "Claude" }],
  pending: [],
  deliverables: [],
  handoff: "",
  ...over
});

describe("T1 read without project lists projects and counters", () => {
  it("lists ids and returns the 6.3 counters", () => {
    const id = seedProject(ctx.store, "alpha");
    const r = tools(ctx.store, "Claude").read() as { code: string; payload: { projects: Array<{ id: string }>; counters: Record<string, number> } };
    expect(r.code).toBe("ok");
    expect(r.payload.projects.map((p) => p.id)).toContain(id);
    for (const k of ["reads", "saves", "rejected_saves", "handoffs"]) expect(k in r.payload.counters).toBe(true);
  });
});

describe("T2 read records the read", () => {
  it("stores author+version after a read", () => {
    const id = seedProject(ctx.store, "beta");
    tools(ctx.store, "Grok Bot").read({ project: id });
    const rd = ctx.store.getRead("Grok Bot", id);
    expect(rd).not.toBeNull();
    expect(rd!.version).toBe(1);
  });
});

describe("T3 save without read -> E_READ_FIRST", () => {
  it("rejects a save from an author that never read", () => {
    const id = seedProject(ctx.store, "gamma");
    const r = tools(ctx.store, "Grok Bot").save(id, 1, sheetWith());
    expect(r.code).toBe("E_READ_FIRST");
    expect((r.payload as { message: string }).message).toBe(ERRORS.E_READ_FIRST);
  });
});

describe("T4 save with read older than 60 min -> E_READ_FIRST", () => {
  it("expires the read window", () => {
    const id = seedProject(ctx.store, "delta");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    setReadAt(ctx.store, "Claude", id, Date.now() - 61 * 60 * 1000);
    const r = t.save(id, 1, sheetWith());
    expect(r.code).toBe("E_READ_FIRST");
  });
});

describe("T5 stale base_version -> E_VERSION with current sheet", () => {
  it("returns the current sheet to merge into", () => {
    const id = seedProject(ctx.store, "epsilon");
    const c = tools(ctx.store, "Claude");
    c.read({ project: id });
    c.save(id, 1, sheetWith({ now: "by claude" })); // v2 by Claude
    const g = tools(ctx.store, "Grok Bot");
    g.read({ project: id }); // Grok reads v2
    const r = g.save(id, 1, sheetWith({ now: "grok stale" })); // claims base v1, current is v2
    expect(r.code).toBe("E_VERSION");
    const p = r.payload as { message: string; version: number; sheet: { now: string } };
    expect(p.message).toBe(ERRORS.E_VERSION);
    expect(p.version).toBe(2);
    expect(p.sheet.now).toBe("by claude");
  });
});

describe("T6 dropping an item without remove -> E_DROPPED with ids", () => {
  it("names the lost ids", () => {
    const id = seedProject(ctx.store, "zeta");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith({ decisions: [{ text: "d1" }], pending: [{ what: "p1" }] }));
    const r = t.save(id, 2, sheetWith({ decisions: [], pending: [] }));
    expect(r.code).toBe("E_DROPPED");
    const msg = (r.payload as { message: string }).message;
    expect(msg).toBe(ERRORS.E_DROPPED.replace("{ids}", "D1, P1"));
  });
});

describe("T7 remove works", () => {
  it("drops listed ids only", () => {
    const id = seedProject(ctx.store, "eta");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith({ decisions: [{ text: "d1" }, { text: "d2" }] }));
    const r = t.save(id, 2, sheetWith({ decisions: [{ id: "D2", text: "d2" }] }), ["D1"]);
    expect(r.code).toBe("ok");
    const data = (r.payload as { data: { sheet: { decisions: Array<{ id: string; text: string }> } } }).data;
    expect(data.sheet.decisions).toEqual([{ id: "D2", text: "d2", by: "", date: expect.any(String) }]);
  });
});

describe("T8 decision text edit -> E_DECISION_CHANGED", () => {
  it("keeps saved decision texts immutable", () => {
    const id = seedProject(ctx.store, "theta");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith({ decisions: [{ text: "original" }] }));
    const r = t.save(id, 2, sheetWith({ decisions: [{ id: "D1", text: "edited" }] }));
    expect(r.code).toBe("E_DECISION_CHANGED");
    expect((r.payload as { message: string }).message).toBe(ERRORS.E_DECISION_CHANGED.replace("{id}", "D1"));
  });
});

describe("T9 ids assigned and never reused after removal", () => {
  it("continues numbering after removes", () => {
    const id = seedProject(ctx.store, "iota");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith({ decisions: [{ text: "a" }, { text: "b" }] }));
    t.save(id, 2, sheetWith({ decisions: [{ id: "D2", text: "b" }] }), ["D1"]);
    const r = t.save(id, 3, sheetWith({ decisions: [{ id: "D2", text: "b" }, { text: "c" }] }));
    expect(r.code).toBe("ok");
    const ds = (r.payload as { data: { sheet: { decisions: Array<{ id: string }> } } }).data.sheet.decisions;
    expect(ds.map((d) => d.id)).toEqual(["D2", "D3"]);
  });
});

describe("T10 each limit in 5.3 -> E_SHAPE naming the field", () => {
  const cases: Array<[string, () => unknown]> = [
    ["goal", () => sheetWith({ goal: "x".repeat(201) })],
    ["now", () => sheetWith({ now: "x".repeat(601) })],
    ["decision.text", () => sheetWith({ decisions: [{ text: "x".repeat(201) }] })],
    ["decision.by", () => sheetWith({ decisions: [{ text: "ok", by: "x".repeat(61) }] })],
    ["decisions", () => sheetWith({ decisions: Array.from({ length: 21 }, (_, i) => ({ text: `d${i}` })) })],
    ["pending.what", () => sheetWith({ pending: [{ what: "x".repeat(201) }] })],
    ["pending.for", () => sheetWith({ pending: [{ what: "ok", for: "x".repeat(61) }] })],
    ["pending.by", () => sheetWith({ pending: [{ what: "ok", by: "x".repeat(61) }] })],
    ["pending", () => sheetWith({ pending: Array.from({ length: 11 }, (_, i) => ({ what: `p${i}` })) })],
    ["deliverable.label", () => sheetWith({ deliverables: [{ label: "x".repeat(101), url: "https://e.test/a" }] })],
    ["deliverables", () => sheetWith({ deliverables: Array.from({ length: 11 }, (_, i) => ({ label: `l${i}`, url: "https://e.test/a" })) })],
    ["handoff", () => sheetWith({ handoff: "x".repeat(3001) })]
  ];
  for (const [field, mk] of cases) {
    it(`E_SHAPE names ${field}`, () => {
      const id = seedProject(ctx.store, `kap-${field.replace(/[^a-z]/gi, "")}`);
      const t = tools(ctx.store, "Claude");
      t.read({ project: id });
      const r = t.save(id, 1, mk());
      expect(r.code).toBe("E_SHAPE");
      expect((r.payload as { message: string }).message).toContain(field);
      expect((r.payload as { message: string }).message).toMatch(/^The sheet does not have the right shape: .+\.$/);
    });
  }
  it("project name over 60 -> E_SHAPE names name", () => {
    const r = tools(ctx.store, "Claude").create("n".repeat(61));
    expect(r.code).toBe("E_SHAPE");
    expect((r.payload as { message: string }).message).toContain("name");
  });
  it("context over 3000 -> E_SHAPE names context", () => {
    const r = tools(ctx.store, "Claude").create("valid name", "c".repeat(3001));
    expect(r.code).toBe("E_SHAPE");
    expect((r.payload as { message: string }).message).toContain("context");
  });
});

describe("T11 http:// deliverable -> E_SHAPE", () => {
  it("rejects non-https urls", () => {
    const id = seedProject(ctx.store, "lambda");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    const r = t.save(id, 1, sheetWith({ deliverables: [{ label: "site", url: "http://example.com/x" }] }));
    expect(r.code).toBe("E_SHAPE");
    expect((r.payload as { message: string }).message).toContain("deliverable.url");
  });
});

describe("T12 save never changes context", () => {
  it("keeps context bytes identical across saves", () => {
    const id = seedProject(ctx.store, "project-mu");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.setContext(id, 1, "for Albert; formal tone");
    t.read({ project: id });
    t.save(id, 1, sheetWith({ goal: "g2" }));
    const p = ctx.store.getProject(id)!;
    expect(p.context).toBe("for Albert; formal tone");
    expect(p.context_version).toBe(2);
  });
});

describe("T13 set_context version check", () => {
  it("rejects a stale base_context_version", () => {
    const id = seedProject(ctx.store, "project-nu");
    const c = tools(ctx.store, "Claude");
    c.read({ project: id });
    c.setContext(id, 1, "v2");
    const g = tools(ctx.store, "Grok Bot");
    g.read({ project: id });
    const r = g.setContext(id, 1, "stale");
    expect(r.code).toBe("E_VERSION");
  });
});

describe("T14 history keeps exactly 20", () => {
  it("prunes old versions", () => {
    const id = seedProject(ctx.store, "project-xi");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    for (let v = 1; v <= 25; v++) {
      t.save(id, v, sheetWith({ now: `n${v}` }));
    }
    const p = ctx.store.getProject(id)!;
    expect(p.version).toBe(26);
    const hist = tools(ctx.store, "Claude").read({ project: id, history: true });
    const body = (hist.payload as { data: { history: Array<{ version: number }> } }).data.history;
    expect(body.history.length).toBe(20);
    expect(body.history[0].version).toBe(5);
    expect(body.history[19].version).toBe(24);
    void p;
  });
});

describe("T15 restore creates a new version", () => {
  it("copies an old sheet forward", () => {
    const id = seedProject(ctx.store, "omicron");
    const t = tools(ctx.store, "Claude");
    // restore_version needs a fresh read (5.4.5), unlike save_project
    t.read({ project: id });
    t.save(id, 1, sheetWith({ now: "first" })); // v2
    t.save(id, 2, sheetWith({ now: "second" })); // v3
    ctx.store.setReadTime("Claude", id, Date.now() - 61 * 60 * 1000); // expire the auto-read from the save
    const r = t.restore(id, 1, 3);
    expect(r.code).toBe("E_READ_FIRST"); // stale read is rejected for restore too
    t.read({ project: id });
    const r2 = t.restore(id, 1, 3);
    expect(r2.code).toBe("ok");
    const data = (r2.payload as { data: { version: number; sheet: { now: string } } }).data;
    expect(data.version).toBe(4);
    expect(data.sheet.now).toBe("first");
  });
  it("unknown kept version -> E_NO_VERSION with kept list", () => {
    const id = seedProject(ctx.store, "project-pi");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith()); // v2; history holds v1 and v2
    t.read({ project: id }); // fresh read for restore (5.4.5)
    const r = t.restore(id, 99, 2);
    expect(r.code).toBe("E_NO_VERSION");
    expect((r.payload as { message: string }).message).toBe(ERRORS.E_NO_VERSION);
    expect((r.payload as { kept_versions: number[] }).kept_versions).toContain(1);
  });
});

describe("T16 handoff counter matches 6.3 (Claude -> Grok Bot -> Claude)", () => {
  it("counts exactly the cross-author reads-then-saves", () => {
    const id = seedProject(ctx.store, "rho");
    const c = tools(ctx.store, "Claude");
    const g = tools(ctx.store, "Grok Bot");
    c.read({ project: id });
    c.save(id, 1, sheetWith({ now: "claude" })); // v2 by Claude
    g.read({ project: id }); // read v2 by Grok Bot -> handoff #1
    g.save(id, 2, sheetWith({ now: "grok" })); // v3
    c.read({ project: id }); // read v3 by Claude -> handoff #2
    c.save(id, 3, sheetWith({ now: "claude2" })); // v4
    const counters = (ctx.store.counters7d() as Record<string, number>);
    expect(counters.handoffs).toBe(2);
    expect(counters.saves).toBe(3);
    expect(counters.reads).toBe(4); // create also records a read but not a read_project call
    // same-author save must not count
    c.save(id, 4, sheetWith({ now: "claude3" }));
    expect((ctx.store.counters7d() as Record<string, number>).handoffs).toBe(2);
  });
});

describe("T17 header ages", () => {
  const id0 = "sigma";
  it.each([
    [5 * 60 * 1000, "Saved 5 min ago by Claude · version 2."],
    [(2 * 60 + 10) * 60 * 1000, "Saved 2 h 10 min ago by Claude · version 2."],
    [3 * 24 * 60 * 60 * 1000, "Saved 3 days ago by Claude · version 2."]
  ])("age %i ms", async (ms, expected) => {
    const id = seedProject(ctx.store, id0);
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    t.save(id, 1, sheetWith());
    setSavedAt(ctx.store, id, Date.now() - ms);
    const r = t.read({ project: id });
    const text = (r.payload as { text: string }).text;
    expect(text.split("\n")[0]).toBe(expected);
    expect(text.startsWith(expected)).toBe(true);
    expect(text).toContain(MARKER_START);
  });
  it("new project never saved", () => {
    const id = seedProject(ctx.store, "tau");
    const r = tools(ctx.store, "Grok Bot").read({ project: id });
    expect((r.payload as { text: string }).text.split("\n")[0]).toBe("Not saved yet · version 1.");
  });
});

describe("T18 author comes from the connection, never from sheet fields", () => {
  it("ignores a spoofed saved_by inside the sheet", () => {
    const id = seedProject(ctx.store, "upsilon");
    const t = tools(ctx.store, "Claude");
    t.read({ project: id });
    const r = t.save(id, 1, sheetWith({ saved_by: "Grok Bot", author: "someone" } as Record<string, unknown>));
    // unknown keys are rejected by shape rules; either way the stored author is the connection's
    if (r.code === "ok") {
      expect(ctx.store.getProject(id)!.saved_by).toBe("Claude");
    } else {
      expect(r.code).toBe("E_SHAPE");
      const clean = t.save(id, 1, sheetWith());
      expect(clean.code).toBe("ok");
      expect((clean.payload as { data: { sheet: unknown } }).data.sheet).not.toHaveProperty("saved_by");
      expect(ctx.store.getProject(id)!.saved_by).toBe("Claude");
    }
  });
});
