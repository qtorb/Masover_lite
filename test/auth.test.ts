import { createHash, randomBytes } from "node:crypto";
import * as net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Server } from "node:http";
import type { TestCtx } from "./helpers.js";
import { makeCtx, OWNER } from "./helpers.js";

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

// ---- T25: systemd unit contains every line required by 4b ----
const HARDENING = [
  "ProtectHome=yes",
  "PrivateDevices=yes",
  "CapabilityBoundingSet=",
  "RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX",
  "SystemCallFilter=@system-service",
  "UMask=0077",
  "ProtectKernelTunables=yes",
  "ProtectKernelModules=yes",
  "ProtectControlGroups=yes"
];
const NODE = "/opt/fitxa/node/bin/node";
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
      "PrivateTmp=yes",
      ...HARDENING,
      // MQ1-4 2.1
      `ExecStart=${NODE} /opt/fitxa/build/index.js`,
      "RuntimeDirectory=fitxa",
      "RuntimeDirectoryMode=0755",
      "Requires=fitxa-nft.service"
    ]) {
      expect(unit.split("\n")).toContain(line);
    }
  });
  it("starts after the nftables table", async () => {
    const fs = await import("node:fs");
    const unit = fs.readFileSync("deploy/fitxa.service", "utf8");
    expect(unit).toMatch(/^After=.*\bfitxa-nft\.service\b/m);
  });
  for (const [name, script] of [["fitxa-backup", "backup"], ["fitxa-check", "check-isolation"]]) {
    it(`${name}.service has the same hardening and Fitxa's own Node`, async () => {
      const fs = await import("node:fs");
      const unit = fs.readFileSync(`deploy/${name}.service`, "utf8").split("\n");
      for (const line of [
        ...HARDENING,
        "User=fitxa",
        "ProtectSystem=strict",
        "ReadWritePaths=/var/lib/fitxa",
        `ExecStart=${NODE} /opt/fitxa/build/scripts/${script}.mjs`
      ]) {
        expect(unit).toContain(line);
      }
      expect(fs.existsSync(`scripts/${script}.mjs`)).toBe(true);
    });
  }
  it("the isolation template has exactly its lines (MQ1-4 2.2, ROS-58)", async () => {
    const fs = await import("node:fs");
    expect(fs.readFileSync("deploy/isolation.conf.template", "utf8")).toBe(
      "[Service]\nIPAddressDeny=any\nIPAddressAllow=__DNS_ADDRESSES__ __SMTP_ADDRESSES__\n" +
        "TemporaryFileSystem=/srv /var/lib /opt\nBindPaths=/var/lib/fitxa\nBindReadOnlyPaths=/opt/fitxa\n" +
        "InaccessiblePaths=__PRIVATE_PATHS__\n"
    );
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
const CHECK_SCRIPT = "scripts/check-isolation.mjs";
const LOGIN_SCRIPT = "scripts/smtp-login.mjs";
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
      // MQ1-4 1.3: the operator's isolation check opens test connections by
      // design. The server never imports it (T32), and it uses no other primitive.
      if (f === CHECK_SCRIPT) {
        expect(src, f).not.toMatch(/\bfetch\s*\(|node:(https?|tls|dgram|dns|http2)|nodemailer/);
        continue;
      }
      // MQ1-5 2: the SMTP login of that check. TLS to SMTP_HOST, nothing else, and
      // no command that could send a message.
      if (f === LOGIN_SCRIPT) {
        expect(src, f).not.toMatch(/\bfetch\s*\(|node:(https?|dgram|dns|http2)|nodemailer|MAIL FROM|RCPT TO|rejectUnauthorized/i);
        continue;
      }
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
    for (const f of files.filter((x) => x !== CHECK_SCRIPT && x !== LOGIN_SCRIPT)) {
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
    // MQ1-3 5.5: no IPv4 address other than loopback / the local resolver / "any".
    const ipv4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
    const ipv4Allowed = ["127.0.0.1", "127.0.0.53", "0.0.0.0"];
    const offenders: string[] = [];
    for (const f of files) {
      if (skip(f)) continue;
      const content = cp.execSync(`git show :"${f}"`, { encoding: "utf8" });
      if (keyLike.test(content)) offenders.push(`${f}: key-like string`);
      if (realEmail.test(content)) offenders.push(`${f}: real email`);
      for (const ip of content.match(ipv4) ?? []) {
        if (!ipv4Allowed.includes(ip)) offenders.push(`${f}: IPv4 address`);
      }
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

// ---- MCP over HTTP with a signed-in token ----
interface McpReply {
  result?: { isError?: boolean; content?: Array<{ text: string }>; tools?: Array<{ name: string }> };
}
async function mcpClient(token: string): Promise<(method: string, params?: unknown) => Promise<McpReply>> {
  let session = "";
  let id = 0;
  const post = async (body: unknown): Promise<string> => {
    const r = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {})
      },
      body: JSON.stringify(body)
    });
    session = r.headers.get("mcp-session-id") ?? session;
    return r.text();
  };
  const call = async (method: string, params: unknown = {}): Promise<McpReply> => {
    const text = await post({ jsonrpc: "2.0", id: ++id, method, params });
    const line = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(line ? line.slice(6) : text) as McpReply;
  };
  await call("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" }
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return call;
}

// ---- T23: rate limit, 300 calls per hour per author ----
describe("T23 rate limit E_RATE", () => {
  it("the 301st call in the hour gets E_RATE, another author is unaffected", async () => {
    const cReg = await register([CLAUDE_REDIRECT]);
    const gReg = await register(GROK_PAIR);
    const claude = await mcpClient((await signIn(cReg.body.client_id!, CLAUDE_REDIRECT)).access);
    const grok = await mcpClient((await signIn(gReg.body.client_id!, GROK_PAIR[0])).access);
    const read = { name: "read_project", arguments: {} };
    for (let i = 1; i <= 300; i++) {
      const r = await claude("tools/call", read);
      expect(r.result?.isError, `call ${i}`).toBe(false);
    }
    const r301 = await claude("tools/call", read);
    expect(r301.result?.isError).toBe(true);
    expect(r301.result?.content?.[0].text).toContain("E_RATE");
    expect(r301.result?.content?.[0].text).toContain("Too many calls. Try again in a few minutes.");
    // Per-author limit: Grok Bot still works.
    expect((await grok("tools/call", read)).result?.isError).toBe(false);
  });
});

// ---- T26-T29: the authorization code at /token ----
async function freshCode(): Promise<{ clientId: string; code: string; verifier: string }> {
  const clientId = (await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"])).body.client_id!;
  const { location, verifier } = await browserSignIn(clientId, CLAUDE_REDIRECT);
  return { clientId, code: location.searchParams.get("code")!, verifier };
}
async function exchange(
  c: { clientId: string; code: string; verifier: string },
  over: Record<string, string | undefined> = {}
): Promise<{ status: number; error?: string; access_token?: string }> {
  const fields: Record<string, string | undefined> = {
    grant_type: "authorization_code",
    code: c.code,
    redirect_uri: CLAUDE_REDIRECT,
    client_id: c.clientId,
    code_verifier: c.verifier,
    ...over
  };
  const sent = Object.entries(fields).filter((e): e is [string, string] => e[1] !== undefined);
  const r = await fetch(`${base}/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(sent).toString()
  });
  return { status: r.status, ...((await r.json()) as { error?: string; access_token?: string }) };
}
function ageRows(table: "auth_codes" | "code_emails", column: string, ms: number): void {
  (ctx.store as unknown as { db: { prepare(q: string): { run(n: number): unknown } } }).db
    .prepare(`UPDATE ${table} SET ${column} = ${column} - ?`)
    .run(ms);
}

describe("T26 PKCE at /token", () => {
  it("wrong code_verifier -> invalid_grant", async () => {
    const r = await exchange(await freshCode(), { code_verifier: pkce().verifier });
    expect(r).toEqual({ status: 400, error: "invalid_grant" });
  });
  it("no code_verifier -> invalid_grant", async () => {
    const r = await exchange(await freshCode(), { code_verifier: undefined });
    expect(r).toEqual({ status: 400, error: "invalid_grant" });
  });
});

describe("T27 redirect_uri at /token", () => {
  it("a different redirect_uri -> invalid_grant", async () => {
    const r = await exchange(await freshCode(), { redirect_uri: "https://claude.com/api/mcp/auth_callback" });
    expect(r).toEqual({ status: 400, error: "invalid_grant" });
  });
});

describe("T28 authorization code is single use", () => {
  it("the second use -> invalid_grant", async () => {
    const c = await freshCode();
    expect((await exchange(c)).status).toBe(200);
    expect(await exchange(c)).toEqual({ status: 400, error: "invalid_grant" });
  });
});

describe("T29 authorization code lives 60 seconds", () => {
  it("after 61 seconds -> invalid_grant; after 50 seconds it still works", async () => {
    const late = await freshCode();
    ageRows("auth_codes", "created_at", 61_000);
    expect(await exchange(late)).toEqual({ status: 400, error: "invalid_grant" });
    const inTime = await freshCode();
    ageRows("auth_codes", "created_at", 50_000);
    expect((await exchange(inTime)).status).toBe(200);
  });
});

// ---- T30: PKCE S256 is required at /authorize ----
describe("T30 /authorize without PKCE S256", () => {
  for (const [label, pk] of [
    ["no code_challenge", { code_challenge_method: "S256" }],
    ["code_challenge_method=plain", { code_challenge: "abc", code_challenge_method: "plain" }]
  ] as Array<[string, Record<string, string>]>) {
    it(`${label} -> refused, no email form, nothing sent`, async () => {
      const clientId = (await register([CLAUDE_REDIRECT])).body.client_id!;
      const q = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: CLAUDE_REDIRECT,
        ...pk
      });
      const get = await fetch(`${base}/authorize?${q}`);
      expect(get.status).toBe(400);
      expect(await get.text()).not.toContain("<form");
      // Skipping the page and posting the email directly is refused too.
      const post = await fetch(`${base}/authorize?${q}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ email: OWNER }).toString()
      });
      expect(post.status).toBe(400);
      expect(await post.text()).not.toContain("<form");
      expect(ctx.mailer.sent.length).toBe(0);
    });
  }
});

// ---- T31: at most 5 code emails per hour ----
describe("T31 code email limit", () => {
  it("the 6th request in one hour sends nothing and shows the same page", async () => {
    const clientId = (await register([CLAUDE_REDIRECT])).body.client_id!;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256"
    });
    const pageUrl = `${base}/authorize?${q}`;
    const ask = async (): Promise<string> => {
      const form = parseForms(await (await fetch(pageUrl)).text(), pageUrl)[0];
      const r = await fetch(form.action, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...form.fields, email: OWNER }).toString()
      });
      expect(r.status).toBe(200);
      // The session id is random on every page; everything else must match.
      return (await r.text()).replace(/name="session" value="[^"]*"/, "");
    };
    let fifth = "";
    for (let i = 0; i < 5; i++) fifth = await ask();
    expect(ctx.mailer.sent.length).toBe(5);
    const sixth = await ask();
    expect(sixth).toContain("If this email can use Fitxa, a code is on its way.");
    expect(sixth).toBe(fifth);
    expect(ctx.mailer.sent.length).toBe(5);
    // One hour later a code goes out again.
    ageRows("code_emails", "sent_at", 60 * 60 * 1000);
    await ask();
    expect(ctx.mailer.sent.length).toBe(6);
  });
});

// ---- T32: exactly five tools; no command, network or file module in src/ ----
describe("T32 tools and imports", () => {
  it("the MCP server exposes exactly the five tools of MQ1-1", async () => {
    const clientId = (await register([CLAUDE_REDIRECT])).body.client_id!;
    const call = await mcpClient((await signIn(clientId, CLAUDE_REDIRECT)).access);
    const names = (await call("tools/list")).result!.tools!.map((t) => t.name).sort();
    expect(names).toEqual(["create_project", "read_project", "restore_version", "save_project", "set_context"]);
  });
  it("src/ imports no child_process, dgram or net, and fs only in the store and index.ts", async () => {
    const fs = await import("node:fs");
    const files = (fs.readdirSync("src", { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(5);
    // static import, side-effect import, dynamic import() and require()
    const imports = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`]([^"'`]+)["'`]/g;
    for (const f of files) {
      const mods = [...fs.readFileSync(`src/${f}`, "utf8").matchAll(imports)].map((m) => m[1].replace(/^node:/, ""));
      for (const m of mods) {
        expect(["child_process", "dgram", "net"], `${f} imports ${m}`).not.toContain(m);
        expect(m, f).not.toMatch(/check-isolation|smtp-login/);
        // index.ts: the socket file only (MQ1-4 1.2)
        if (f !== "store.ts" && f !== "index.ts") expect(["fs", "fs/promises"], `${f} imports ${m}`).not.toContain(m);
      }
    }
    const index = fs.readFileSync("src/index.ts", "utf8");
    expect(index).toContain('import { chmodSync, lstatSync, rmSync } from "node:fs";');
    for (const call of index.match(/\b(?:chmodSync|lstatSync|rmSync)\([^,)]*/g) ?? []) {
      expect(call).toMatch(/\(cfg\.socketPath$/);
    }
  });
});

// ---- T34: a code email that fails leaves its error code in the log, and nothing else ----
describe("T34 failed code email", () => {
  const failures: [string, unknown, string][] = [
    ["SMTP reply", Object.assign(new Error(`535 refused for ${OWNER}`), { code: "EAUTH", responseCode: 535 }), "535"],
    ["Node error", Object.assign(new Error(`connect failed ${OWNER}`), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
    ["unsafe code", Object.assign(new Error("x"), { code: `bad ${OWNER}` }), "unknown"],
    ["not an error object", undefined, "unknown"]
  ];
  it.each(failures)("%s: one line on stderr, no address, same page", async (_name, failure, code) => {
    const clientId = (await register([CLAUDE_REDIRECT])).body.client_id!;
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_REDIRECT,
      state: "s",
      code_challenge: pkce().challenge,
      code_challenge_method: "S256"
    });
    const ask = async () => {
      const res = await fetch(`${base}/authorize?${q}`, { method: "POST", body: new URLSearchParams({ email: OWNER }) });
      // The session id is random on every page; everything else must match.
      return { status: res.status, text: (await res.text()).replace(/name="session" value="[^"]*"/, "") };
    };
    let numeric = "";
    const send = vi.spyOn(ctx.mailer, "sendCode").mockImplementation(async (_to: string, c: string) => {
      numeric = c;
      throw failure;
    });
    const written: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void written.push(a.join(" ")));
    let page;
    try {
      page = await ask();
    } finally {
      err.mockRestore();
      send.mockRestore();
    }
    expect(written).toEqual([`code email failed: ${code}`]);
    expect(written.join("")).not.toContain("@");
    expect(numeric).toMatch(/^\d{6}$/);
    expect(written.join("")).not.toContain(numeric);
    // The same page as when the email goes out.
    expect(page).toEqual(await ask());
    expect(page.status).toBe(200);
  });
});

// ---- MQ1-6: what a client sees before sign-in ----
describe("T35 GET /mcp", () => {
  it("without a valid token: 401 that points to the resource metadata, like POST", async () => {
    const seen = [];
    for (const init of [{}, { headers: { authorization: "Bearer nope" } }, { method: "POST" }]) {
      const r = await fetch(`${base}/mcp`, init);
      seen.push({ status: r.status, challenge: r.headers.get("www-authenticate"), body: await r.text() });
    }
    expect(seen[0].status).toBe(401);
    expect(seen[0].challenge).toBe(
      `Bearer realm="fitxa", resource_metadata="${ctx.cfg.baseUrl}/.well-known/oauth-protected-resource"`
    );
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[2]).toEqual(seen[0]);
  });
  it("with a valid token: 405, only POST", async () => {
    const clientId = (await register([CLAUDE_REDIRECT])).body.client_id!;
    const { access } = await signIn(clientId, CLAUDE_REDIRECT);
    const r = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${access}` } });
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("POST");
  });
});

describe("T36 resource metadata", () => {
  it("answers the same at the root and at the /mcp path", async () => {
    for (const path of ["", "/mcp"]) {
      const r = await fetch(`${base}/.well-known/oauth-protected-resource${path}`);
      expect(r.status, path).toBe(200);
      expect(await r.json(), path).toEqual({
        resource: `${ctx.cfg.baseUrl}/mcp`,
        authorization_servers: [ctx.cfg.baseUrl]
      });
    }
  });
});
