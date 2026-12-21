import { createHash, randomBytes } from "node:crypto";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import type { Server } from "node:http";
import type { TestCtx } from "./helpers.js";
import { makeCtx, OWNER, tools as toolsOf } from "./helpers.js";
import { slugProjectId } from "../src/sheet.js";

let ctx: TestCtx;
let server: Server;
let base: string;

beforeEach(async () => {
  ctx = makeCtx();
  const app = createApp({ store: ctx.store, cfg: ctx.cfg, mailer: ctx.mailer, rejectedRedirects: [] });
  await new Promise<void>((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("no address");
  base = `http://127.0.0.1:${addr.port}`;
});
afterEach(() => {
  server.close();
  ctx.cleanup();
});

const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const GROK_PAIR = ["https://www.cursor.com/agents/mcp/oauth/callback", "http://localhost:8787/callback"];

function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function register(uris: string[]): Promise<{ status: number; body: { client_id?: string } }> {
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: uris })
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as { client_id?: string } };
}

/** Minimal HTTP/1.1 over a socket so header case is exactly what we send. */
function rawHttp(opts: {
  port: number;
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body?: string;
}): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(opts.port, "127.0.0.1", () => {
      const len = Buffer.byteLength(opts.body ?? "");
      const lines = [`${opts.method} ${opts.path} HTTP/1.1`];
      for (const [k, v] of opts.headers) lines.push(`${k}: ${v}`);
      if (opts.body !== undefined) lines.push(`Content-Length: ${len}`);
      sock.write(lines.join("\r\n") + "\r\n\r\n" + (opts.body ?? ""));
    });
    let data = "";
    sock.on("data", (d) => (data += d.toString()));
    sock.on("end", () => {
      const sep = data.indexOf("\r\n\r\n");
      const head = data.slice(0, sep).split("\r\n");
      const status = Number(head[0].split(" ")[1]);
      const headers: Record<string, string> = {};
      for (const l of head.slice(1)) {
        const i = l.indexOf(": ");
        if (i > 0) headers[l.slice(0, i).toLowerCase()] = l.slice(i + 2);
      }
      resolve({ status, headers, text: data.slice(sep + 4) });
    });
    sock.on("error", reject);
  });
}

// ---- Browser-like helpers (MQ1-2d) ----
// These act exactly like a browser: they take each form's action attribute from
// the page, decode HTML entities, resolve it against the current page URL, and
// post ONLY the form's own fields (hidden inputs + email/code) to that address.
// No query string is ever added by hand.

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'" };
function decodeEntities(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m);
}

interface FormInfo {
  action: string; // absolute, resolved against the page URL
  fields: Record<string, string>; // every input in the form (hidden included), by name
}

function parseForms(html: string, pageUrl: string): FormInfo[] {
  const forms: FormInfo[] = [];
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let fm: RegExpExecArray | null;
  while ((fm = formRe.exec(html)) !== null) {
    const attrs = fm[1];
    const inner = fm[2];
    const actionRaw = attrs.match(/action="([^"]*)"/i)?.[1] ?? "";
    const action = new URL(decodeEntities(actionRaw), pageUrl).toString();
    const fields: Record<string, string> = {};
    const inputRe = /<input\b([^>]*)>/gi;
    let im: RegExpExecArray | null;
    while ((im = inputRe.exec(inner)) !== null) {
      const name = im[1].match(/name="([^"]*)"/i)?.[1];
      if (!name) continue;
      const value = decodeEntities(im[1].match(/value="([^"]*)"/i)?.[1] ?? "");
      fields[decodeEntities(name)] = value;
    }
    forms.push({ action, fields });
  }
  return forms;
}

/** GET the authorize page, then submit its forms exactly as a browser would. */
async function browserSignIn(clientId: string, redirectUri: string): Promise<{ location: URL; verifier: string }> {
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-browser"
  });
  const pageUrl = `${base}/authorize?${q}`;
  const g = await fetch(pageUrl);
  if (g.status !== 200) throw new Error(`authorize GET status ${g.status}`);
  const emailForm = parseForms(await g.text(), pageUrl)[0];
  // Browser posts ONLY the form's own fields to the form's own action URL.
  const p1 = await fetch(emailForm.action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...emailForm.fields, email: OWNER }).toString(),
    redirect: "manual"
  });
  if (p1.status !== 200) throw new Error(`email POST status ${p1.status}`);
  const p1Url = new URL(p1.url ?? emailForm.action);
  const codeForm = parseForms(await p1.text(), p1Url.toString())[0];
  const sent = ctx.mailer.sent.at(-1);
  if (!sent) throw new Error("no code was emailed");
  const p2 = await fetch(codeForm.action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...codeForm.fields, code: sent.code }).toString(),
    redirect: "manual"
  });
  if (p2.status !== 302) throw new Error(`verify POST status ${p2.status}, not a redirect`);
  return { location: new URL(p2.headers.get("location")!), verifier };
}

/** Full browser-like sign-in; returns the access token. */
async function signIn(clientId: string, redirectUri: string): Promise<{ access: string; refresh: string }> {
  const { location, verifier } = await browserSignIn(clientId, redirectUri);
  const authCode = location.searchParams.get("code")!;
  const tokRes = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: authCode,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier
    }).toString()
  });
  const t = (await tokRes.json()) as { access_token: string; refresh_token: string };
  return { access: t.access_token, refresh: t.refresh_token };
}

// ---- T19: unknown redirect rejected ----
describe("T19 unknown redirect rejected", () => {
  it("rejects a registration with an unknown redirect", async () => {
    const r = await register(["https://evil.example/cb"]);
    expect(r.status).toBe(400);
  });
  it("rejects mixed claude+grok redirects", async () => {
    const r = await register([CLAUDE_REDIRECT, ...GROK_PAIR]);
    expect(r.status).toBe(400);
  });
  it("accepts the two known pairs", async () => {
    expect((await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"])).status).toBe(201);
    expect((await register(GROK_PAIR)).status).toBe(201);
  });
});

// ---- A1: full browser-like sign-in flow ----
describe("full sign-in flow (A1)", () => {
  it("GET /authorize -> POST email form per its action -> POST code form per its action -> 302 -> /token -> /mcp accepted", async () => {
    const reg = await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]);
    const clientId = reg.body.client_id!;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
      state: "st-123"
    });
    // Step 1: GET the authorize page like a browser.
    const g = await fetch(`${base}/authorize?${q}`);
    expect(g.status).toBe(200);
    const pageHtml = await g.text();
    expect(pageHtml).toContain("<title>Fitxa</title>");
    expect(pageHtml).toContain("Your email");
    expect(pageHtml).toContain("Send me a code");
    // The email form's action must itself carry the query string (MQ1-2d):
    // a browser posts to the action URL exactly as written, adding nothing.
    const forms = parseForms(pageHtml, `${base}/authorize?${q}`);
    const emailAction = new URL(forms[0].action);
    expect(emailAction.pathname).toBe("/authorize");
    for (const key of ["client_id", "redirect_uri", "code_challenge"]) {
      expect(emailAction.searchParams.get(key)).toBeTruthy();
    }
    // Steps 2-4 via the shared browser-like helper (no hand-made query strings).
    const { location, verifier } = await browserSignIn(clientId, CLAUDE_REDIRECT);
    expect(location.origin + location.pathname).toBe(CLAUDE_REDIRECT);
    expect(location.searchParams.get("state")).toBe("st-browser");
    const authCode = location.searchParams.get("code")!;
    expect(authCode).toBeTruthy();
    expect(ctx.mailer.sent.at(-1)!.email).toBe(OWNER);
    const tok = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: authCode,
        redirect_uri: CLAUDE_REDIRECT,
        client_id: clientId,
        code_verifier: verifier
      }).toString()
    });
    expect(tok.status).toBe(200);
    const tokens = (await tok.json()) as { access_token: string };
    expect(tokens.access_token).toBeTruthy();
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tokens.access_token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }
      })
    });
    expect(mcp.status).toBe(200);
    expect(await mcp.text()).toContain("serverInfo");
  });

  it("5 wrong codes, then the right one is refused", async () => {
    const reg = await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]);
    const clientId = reg.body.client_id!;
    const { challenge } = pkce();
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256"
    });
    const pageUrl = `${base}/authorize?${q}`;
    const g = await fetch(pageUrl);
    expect(g.status).toBe(200);
    const emailForm = parseForms(await g.text(), pageUrl)[0];
    const p1 = await fetch(emailForm.action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...emailForm.fields, email: OWNER }).toString()
    });
    expect(p1.status).toBe(200);
    const p1Url = new URL(p1.url ?? emailForm.action);
    const codeForm = parseForms(await p1.text(), p1Url.toString())[0];
    const goodCode = ctx.mailer.sent.at(-1)!.code;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(codeForm.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...codeForm.fields, code: "000000" }).toString()
      });
      const t = await r.text();
      if (i < 4) expect(t).toContain("That code is not right.");
    }
    const r6 = await fetch(codeForm.action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...codeForm.fields, code: goodCode }).toString()
    });
    expect(r6.status).toBe(200);
    expect(await r6.text()).toContain("That code has expired. Ask for a new one.");
  });
});

// ---- T22: other email gets no code and the same page text ----
describe("T22 non-owner email", () => {
  it("gets the same page text and receives nothing", async () => {
    const reg = await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]);
    const q = new URLSearchParams({
      response_type: "code",
      client_id: reg.body.client_id!,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256"
    });
    const before = ctx.mailer.sent.length;
    const r = await fetch(`${base}/authorize?${q}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "someone.else@example.test" }).toString()
    });
    const html = await r.text();
    expect(html).toContain("If this email can use Fitxa, a code is on its way.");
    expect(ctx.mailer.sent.length).toBe(before);
  });
});

// ---- refresh rotation (5.1) ----
describe("refresh rotation", () => {
  it("old refresh token dies after one use", async () => {
    const reg = await register(GROK_PAIR);
    const clientId = reg.body.client_id!;
    const { refresh } = await signIn(clientId, GROK_PAIR[0]);
    const rot = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }).toString()
    });
    expect(rot.status).toBe(200);
    const again = await fetch(`${base}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }).toString()
    });
    expect(again.status).toBe(400);
  });
});

// ---- A6: MCP session bound to its author ----
describe("A6 session author", () => {
  it("another token cannot reuse an existing mcp-session-id", async () => {
    const cReg = await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]);
    const gReg = await register(GROK_PAIR);
    const claudeToken = (await signIn(cReg.body.client_id!, CLAUDE_REDIRECT)).access;
    const grokToken = (await signIn(gReg.body.client_id!, GROK_PAIR[0])).access;
    const addr = server.address() as { port: number };
    const initBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } }
    });
    const init = (auth: string, sessionId?: string) =>
      rawHttp({
        port: addr.port,
        method: "POST",
        path: "/mcp",
        headers: [
          ["Host", "127.0.0.1"],
          ["authorization", `Bearer ${auth}`],
          ["content-type", "application/json"],
          ["accept", "application/json, text/event-stream"],
          ...(sessionId ? [["mcp-session-id", sessionId] as [string, string]] : [])
        ],
        body: initBody
      });
    const first = await init(claudeToken);
    expect(first.status).toBe(200);
    const sessionId = first.headers["mcp-session-id"];
    expect(sessionId).toBeTruthy();
    const hijack = await init(grokToken, sessionId);
    expect(hijack.status).toBe(401);
  });

  it("garbage bearer is rejected", async () => {
    const addr = server.address() as { port: number };
    const r = await rawHttp({
      port: addr.port,
      method: "POST",
      path: "/mcp",
      headers: [
        ["Host", "127.0.0.1"],
        ["authorization", "Bearer nope-nope-nope"],
        ["content-type", "application/json"],
        ["accept", "application/json, text/event-stream"]
      ],
      body: "{}"
    });
    expect(r.status).toBe(401);
  });
});

// ---- T24: real app listens on 127.0.0.1 only ----
describe("T24 loopback bind", () => {
  it("accepts on 127.0.0.1 and refuses the machine's other addresses", async () => {
    const addr = server.address() as { port: number };
    // The listening socket is bound to loopback.
    expect((server.address() as net.AddressInfo).address).toBe("127.0.0.1");
    // A real connection to 127.0.0.1 succeeds.
    const r = await fetch(`http://127.0.0.1:${addr.port}/healthz`);
    expect(r.status).toBe(200);
    // Connections to the machine's other addresses are refused.
    const os = await import("node:os");
    const others: string[] = [];
    for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family === "IPv4" && a.address !== "127.0.0.1" && a.address !== "0.0.0.0") {
          others.push(a.address);
        }
        void name;
      }
    }
    for (const ip of others) {
      const ok = await new Promise<boolean>((resolve) => {
        const sock = net.connect(addr.port, ip, 200);
        sock.on("connect", () => {
          sock.destroy();
          resolve(true);
        });
        sock.on("error", () => resolve(false));
        setTimeout(() => {
          sock.destroy();
          resolve(false);
        }, 1500);
      });
      expect(ok, `port ${addr.port} reachable on non-loopback ${ip}`).toBe(false);
    }
    // Config default binds to loopback; index.ts passes cfg.bind to listen().
    const cfgMod = await import("../src/config.js");
    expect(cfgMod.loadConfig({}).bind).toBe("127.0.0.1");
    const fs = await import("node:fs");
    const idx = fs.readFileSync("src/index.ts", "utf8");
    expect(idx).toContain("app.listen(cfg.port, cfg.bind");
    expect(idx).not.toContain("0.0.0.0");
  });
});

// ---- T25: systemd unit contains every line required by 4b ----
describe("T25 systemd unit", () => {
  it("has all isolation directives", async () => {
    const fs = await import("node:fs");
    const unit = fs.readFileSync("deploy/fitxa.service", "utf8");
    for (const line of [
      "User=fitxa",
      "MemoryMax=200M",
      "CPUQuota=25%",
      "Restart=on-failure",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ReadWritePaths=/var/lib/fitxa",
      "PrivateTmp=yes"
    ]) {
      expect(unit).toContain(line);
    }
  });
  it("backup unit runs node, not sqlite3 (A7)", async () => {
    const fs = await import("node:fs");
    const backup = fs.readFileSync("deploy/fitxa-backup.service", "utf8");
    expect(backup).not.toContain("sqlite3");
    expect(backup).toContain("node");
    expect(fs.existsSync("scripts/backup.mjs")).toBe(true);
  });
});

// ---- T20: no AI (R1). Dependency list + real source scan. ----
describe("T20 no AI, no outgoing network except SMTP", () => {
  it("dependency list contains no AI/LLM package", async () => {
    const fs = await import("node:fs");
    const lock = JSON.parse(fs.readFileSync("package-lock.json", "utf8")) as {
      packages: Record<string, unknown>;
    };
    const names = Object.keys(lock.packages)
      .filter((k) => k.startsWith("node_modules/"))
      .map((k) => k.slice("node_modules/".length))
      .filter((k) => !k.includes("/node_modules/")); // top-level entries per package path depth
    // collect ALL nested package names too (deps of deps)
    const all = Object.keys(lock.packages)
      .filter((k) => k.startsWith("node_modules/"))
      .map((k) => k.split("node_modules/").pop()!);
    const banned = /\b(openai|anthropic|langchain|llama|ollama|mistral|cohere|together|replicate|huggingface|transformers|onnx|tensorflow|torch|pytorch|gpt|embeddings?|llm|genai|google-generativeai|azure-openai|bedrock|vertexai|cloudflare-ai)\b/i;
    for (const n of [...new Set([...names, ...all])]) {
      expect(n.toLowerCase()).not.toMatch(banned);
    }
    const pkg = JSON.parse(fs.readFileSync("package.json", "utf8")) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    for (const n of [...Object.keys(pkg.dependencies), ...Object.keys(pkg.devDependencies)]) {
      expect(n.toLowerCase()).not.toMatch(banned);
    }
  });

  it("src/ and scripts/ make no outgoing connection except nodemailer to SMTP_HOST", async () => {
    const fs = await import("node:fs");
    const files = [
      ...fs.readdirSync("src").map((f) => `src/${f}`),
      ...fs.readdirSync("scripts").map((f) => `scripts/${f}`)
    ].filter((f) => fs.statSync(f).isFile());
    // Network primitives that would open an outgoing connection.
    const outbound = /\b(fetch\s*\(|https?\.request\s*\(|https?\.get\s*\(|new\s+WebSocket\b|\baxios\b|\bgot\s*\(|node-fetch|\bundici\b|\bdgram\b|\bnode:tls\b|\btls\.connect\b|\bdns\.lookup|\bdns\.resolve|createConnection\s*\()/;
    for (const f of files) {
      const src = fs.readFileSync(f, "utf8");
      if (f === "src/mailer.ts") {
        // The one allowed exception: nodemailer configured with SMTP host/port.
        expect(src).toContain("nodemailer");
        expect(src).toContain("cfg.smtp.host");
        expect(src).toContain("cfg.smtp.port");
        continue;
      }
      expect(src, f).not.toMatch(outbound);
      expect(src, f).not.toMatch(/nodemailer/);
    }
    // net.connect / net.createConnection appear nowhere in src/scripts either
    // (the server only LISTENS via express/http inside node_modules).
    for (const f of files) {
      expect(fs.readFileSync(f, "utf8"), f).not.toMatch(/\bnet\.connect\b/);
    }
  });
});

// ---- T21: no secrets (R2). Whole-repository scan. ----
describe("T21 no secrets in the repository", () => {
  it("tracked files contain no key-like strings and no real email", async () => {
    const cp = await import("node:child_process");
    const out = cp.execSync("git ls-files -z", { encoding: "utf8" });
    const files = out.split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(5);
    const skip = (f: string) =>
      f.startsWith("node_modules/") || f.startsWith(".git/") || f.startsWith("build/");
    const keyLike =
      /(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,})/;
    // Emails are allowed only on reserved RFC 2606 test domains.
    const realEmail = /[A-Za-z0-9._%+-]+@(?!example\.(com|org|net|test)|localhost)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
    const offenders: string[] = [];
    for (const f of files) {
      if (skip(f)) continue;
      const content = cp.execSync(`git show :"${f}"`, { encoding: "utf8" });
      if (keyLike.test(content)) offenders.push(`${f}: key-like string`);
      if (realEmail.test(content)) offenders.push(`${f}: real email`);
    }
    expect(offenders).toEqual([]);
    // .env.example exists and every value is empty
    const fs = await import("node:fs");
    const envEx = fs.readFileSync(".env.example", "utf8");
    for (const line of envEx.split("\n")) {
      if (line.trim() === "" || line.trim().startsWith("#")) continue;
      expect(line).toMatch(/^[A-Z_]+=$/);
    }
    // no .env committed
    expect(files.filter((f) => f === ".env" || f.endsWith("/.env"))).toEqual([]);
  });
});

// ---- T23: rate limit, 300 calls per hour per author ----
describe("T23 rate limit E_RATE", () => {
  it("the 301st call in the hour gets E_RATE, another author is unaffected", async () => {
    const ctx2 = makeCtx();
    try {
      const tClaude = toolsOf(ctx2.store, "Claude");
      const tGrok = toolsOf(ctx2.store, "Grok Bot");
      // create_project is call #1 of this author's hour.
      const created = tClaude.create(slugProjectId("rate limit project"));
      expect(created.code).toBe("ok");
      // 1 create + 149 reads + 150 saves = exactly 300 real calls in this hour.
      const id0 = slugProjectId("rate limit project");
      // Rule b (fresh read of the CURRENT version) is checked before rule c
      // (MQ1-2 B3), so every save re-reads first: one read + one save per loop.
      // create_project already records a fresh read of version 1, so iteration 0
      // needs no extra read: 1 create + 149 reads + 150 saves = 300 calls.
      const id = id0;
      let version = 1;
      const okCodes: string[] = [];
      for (let i = 0; i < 150; i++) {
        if (i > 0) expect(tClaude.read({ project: id }).code).toBe("ok");
        const r = tClaude.save(id, version, { goal: "rate", now: "" });
        okCodes.push(r.code);
        if (r.code === "ok") version += 1; else break;
      }
      expect(okCodes.length).toBe(150);
      expect(okCodes.every((c) => c === "ok")).toBe(true);
      // Count REAL CALLS, not log rows (MQ1-2e): the five tools only, never the
      // extra "handoff" marker rows. 1 create + 150 reads + 150 saves = 300.
      const realCalls = (ctx2.store as unknown as {
        db: { prepare(q: string): { all(...a: unknown[]): Array<{ n: number }> } };
      })
        .db.prepare(
          `SELECT COUNT(*) AS n FROM calls WHERE author = ? AND tool IN ('read_project','save_project','create_project','set_context','restore_version')`
        )
        .all("Claude")[0];
      expect(realCalls.n).toBe(300);
      // The next call (#301) gets E_RATE with the fixed text (7.3).
      const r301 = tClaude.save(id, version, { goal: "rate", now: "" });
      expect(r301.code).toBe("E_RATE");
      expect(r301.payload).toHaveProperty("text", "Too many calls. Try again in a few minutes.");
      // Per-author limit: Grok Bot still works.
      expect(tGrok.read({}).code).toBe("ok");
    } finally {
      ctx2.cleanup();
    }
  });
});
