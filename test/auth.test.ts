import { createHash, randomBytes } from "node:crypto";
import { net } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

/** Full browser-like sign-in; returns the access token. */
async function signIn(clientId: string, redirectUri: string): Promise<{ access: string; refresh: string }> {
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256"
  });
  const p1 = await fetch(`${base}/authorize?${q}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ email: OWNER }).toString()
  });
  const codePage = await p1.text();
  const action = codePage.match(/<form method="post" action="([^"]+)">/)![1];
  const session = codePage.match(/name="session" value="([^"]+)"/)![1];
  const p2 = await fetch(`${base}${action}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ session, code: ctx.mailer.sent.at(-1)!.code }).toString(),
    redirect: "manual"
  });
  const authCode = new URL(p2.headers.get("location")!).searchParams.get("code")!;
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
  it("GET /authorize -> POST email -> POST code form per its action -> 302 -> /token -> /mcp accepted", async () => {
    const reg = await register([CLAUDE_REDIRECT, "https://claude.com/api/mcp/auth_callback"]);
    const clientId = reg.body.client_id!;
    const { verifier, challenge } = pkce();
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: CLAUDE_REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st-123"
    });
    const g = await fetch(`${base}/authorize?${q}`);
    expect(g.status).toBe(200);
    const pageHtml = await g.text();
    expect(pageHtml).toContain("<title>Fitxa</title>");
    expect(pageHtml).toContain("Your email");
    expect(pageHtml).toContain("Send me a code");
    const emailFormAction = pageHtml.match(/<form method="post" action="([^"]+)">/)![1];
    expect(emailFormAction.split("?")[0]).toBe("/authorize");
    const p1 = await fetch(`${base}${emailFormAction}?${q}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: OWNER }).toString(),
      redirect: "manual"
    });
    expect(p1.status).toBe(200);
    const codePage = await p1.text();
    expect(codePage).toContain("If this email can use Fitxa, a code is on its way.");
    const codeAction = codePage.match(/<form method="post" action="([^"]+)">/)![1];
    expect(decodeURIComponent(codeAction.split("?")[0])).toBe("/authorize/verify");
    const carriedQ = new URLSearchParams(codeAction.split("?")[1] ?? "");
    for (const key of ["client_id", "redirect_uri", "code_challenge"]) {
      expect(carriedQ.get(key)).toBeTruthy();
    }
    expect(codePage).toContain("Connect");
    const sent = ctx.mailer.sent.at(-1)!;
    expect(sent.email).toBe(OWNER);
    const session = codePage.match(/name="session" value="([^"]+)"/)![1];
    const p2 = await fetch(`${base}${codeAction}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ session, code: sent.code }).toString(),
      redirect: "manual"
    });
    expect(p2.status).toBe(302);
    const loc = new URL(p2.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(CLAUDE_REDIRECT);
    expect(loc.searchParams.get("state")).toBe("st-123");
    const authCode = loc.searchParams.get("code")!;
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
    const p1 = await fetch(`${base}/authorize?${q}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: OWNER }).toString()
    });
    const codePage = await p1.text();
    const action = codePage.match(/<form method="post" action="([^"]+)">/)![1];
    const session = codePage.match(/name="session" value="([^"]+)"/)![1];
    const goodCode = ctx.mailer.sent.at(-1)!.code;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}${action}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ session, code: "000000" }).toString()
      });
      const t = await r.text();
      if (i < 4) expect(t).toContain("That code is not right.");
    }
    const r6 = await fetch(`${base}${action}`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ session, code: goodCode }).toString()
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
  it("accepts on 127.0.0.1; the app binds only to loopback", async () => {
    const addr = server.address() as net.AddressInfo;
    expect(addr.address).toBe("127.0.0.1");
    const r = await fetch(`${base}/healthz`);
    expect(r.status).toBe(200);
    const cfg = (await import("../src/config.js")).loadConfig({});
    expect(cfg.bind).toBe("127.0.0.1");
    // index.ts passes cfg.bind to listen(): no public bind anywhere in src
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
