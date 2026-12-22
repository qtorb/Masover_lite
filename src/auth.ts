import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { FitxaConfig } from "./config.js";
import type { Mailer } from "./mailer.js";
import type { Store } from "./store.js";
import { AUTH_TEXTS } from "./texts.js";

// ---- Section 5.1: the ONLY accepted redirect URIs (exact match) ----
const REDIRECTS = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "http://localhost:8787/callback"
] as const;

// ---- Section 5.2: author comes from the connection, fixed at registration ----
export function authorForRedirects(uris: string[]): string | null {
  if (uris.length === 0) return null;
  for (const u of uris) if (!REDIRECTS.includes(u as (typeof REDIRECTS)[number])) return null;
  const hasClaude = uris.some(
    (u) => u === "https://claude.ai/api/mcp/auth_callback" || u === "https://claude.com/api/mcp/auth_callback"
  );
  const hasGrokPair =
    uris.includes("https://www.cursor.com/agents/mcp/oauth/callback") &&
    uris.includes("http://localhost:8787/callback");
  if (hasClaude && !hasGrokPair) return "Claude";
  if (hasGrokPair && !hasClaude) return "Grok Bot";
  return null;
}

const ACCESS_TTL_MS = 60 * 60 * 1000; // 1 hour
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const AUTH_CODE_TTL_MS = 60 * 1000; // OAuth authorization code: 60 seconds at most (MQ1-3 2.1)
const CODE_MAX_ATTEMPTS = 5; // then a new code is needed

function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function safeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

interface Session {
  email: string;
  created: number;
}
const SESSION_TTL_MS = 10 * 60 * 1000;
const sessions = new Map<string, Session>();

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${htmlEscape(
    title
  )}</title></head><body>${body}</body></html>`;
}

export interface AuthRouterDeps {
  store: Store;
  cfg: FitxaConfig;
  mailer: Mailer;
  logRejectedRedirect: (value: string) => void;
}

export function handleRegister(req: Request, res: Response, deps: AuthRouterDeps): void {
  const body = (req.body ?? {}) as { redirect_uris?: unknown };
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  const author = authorForRedirects(uris);
  if (!author) {
    for (const u of uris) {
      if (!REDIRECTS.includes(u as (typeof REDIRECTS)[number])) deps.logRejectedRedirect(u);
    }
    res.status(400).json({ error: "invalid_redirect_uri" });
    return;
  }
  const clientId = randomUUID();
  deps.store.upsertClient(clientId, author, uris);
  res.status(201).json({
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    redirect_uris: uris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none"
  });
}

function qsOf(q: Record<string, unknown>): string {
  return new URLSearchParams(
    Object.entries(q).map(([k, v]) => [k, String(v)])
  ).toString();
}

function authorizeEmailPage(res: Response, q: Record<string, string>, error?: string): void {
  // MQ1-2d: the form's action must carry the same query string as the page.
  // A browser posts to the action URL exactly as written, with NO query string
  // of its own, so /authorize would find nothing in req.query.
  const action = "/authorize" + (Object.keys(q).length > 0 ? "?" + qsOf(q) : "");
  const hidden = Object.entries(q)
    .filter(([k]) => k !== "email")
    .map(([k, v]) => `<input type="hidden" name="${htmlEscape(k)}" value="${htmlEscape(v)}">`)
    .join("");
  const body =
    `<h1>${AUTH_TEXTS.title}</h1>` +
    (error ? `<p>${htmlEscape(error)}</p>` : "") +
    `<form method="post" action="${htmlEscape(action)}">` +
    hidden +
    `<label>${AUTH_TEXTS.labelEmail}<input type="email" name="email" required></label>` +
    `<button type="submit">${AUTH_TEXTS.buttonSendCode}</button>` +
    `</form>`;
  res.status(200).type("html").send(page(AUTH_TEXTS.title, body));
}

export async function handleAuthorizeGet(req: Request, res: Response, deps: AuthRouterDeps): Promise<void> {
  const q = req.query as Record<string, string>;
  const client = q.client_id ? deps.store.getClient(q.client_id) : null;
  const redirectOk = client !== null && !!q.redirect_uri && client.redirect_uris.includes(q.redirect_uri);
  const pkceOk = q.code_challenge_method === "S256" && !!q.code_challenge;
  if (!redirectOk || !pkceOk) {
    if (q.redirect_uri) deps.logRejectedRedirect(String(q.redirect_uri));
    res.status(400).json({ error: redirectOk ? "invalid_request" : "invalid_redirect_uri" });
    return;
  }
  authorizeEmailPage(res, q);
}

export async function handleAuthorizePost(req: Request, res: Response, deps: AuthRouterDeps): Promise<void> {
  const f = req.body ?? {};
  const q = (req.query ?? {}) as Record<string, string>;
  const client = q.client_id ? deps.store.getClient(q.client_id) : null;
  if (!client || !q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri) || q.code_challenge_method !== "S256" || !q.code_challenge) {
    if (q.redirect_uri) deps.logRejectedRedirect(String(q.redirect_uri));
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  const qs = qsOf(q);
  const verifyAction = "/authorize/verify" + (qs.length > 0 ? "?" + qs : "");
  const after =
    `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.afterSubmit}</p>` +
    `<form method="post" action="${htmlEscape(verifyAction)}">` +
    `<input type="hidden" name="session" value="">` +
    `<label>${AUTH_TEXTS.labelCode}<input name="code" inputmode="numeric" autocomplete="one-time-code"></label>` +
    `<button type="submit">${AUTH_TEXTS.buttonConnect}</button>` +
    `</form>`;
  // Same page text whether or not the email is the owner's (5.1 / T22).
  const email = String(f.email ?? "").trim().toLowerCase();
  let sessionToken = "";
  if (email !== "" && email === deps.cfg.ownerEmail) {
    sessionToken = randomUUID();
    sessions.set(sessionToken, { email, created: Date.now() });
    // MQ1-3 2.2: at most 5 code emails per hour. Beyond that: same page, nothing
    // sent, and the last code already sent keeps working until it expires.
    if (deps.store.takeCodeEmailSlot(email)) {
      const numeric = randomCode();
      deps.store.putCode(email, sha256(`${email}:${numeric}`));
      try {
        await deps.mailer.sendCode(email, numeric);
      } catch (err) {
        // Invisible to the requester by design. The log gets the error code only
        // (MQ1-5 1): the error text may carry the address.
        console.error(`code email failed: ${mailErrorCode(err)}`);
      }
    }
  } else {
    sessionToken = randomUUID();
    sessions.set(sessionToken, { email: "", created: Date.now() });
  }
  const body = after.replace(
    '<input type="hidden" name="session" value="">',
    `<input type="hidden" name="session" value="${sessionToken}">`
  );
  res.status(200).type("html").send(page(AUTH_TEXTS.title, body));
}

/** The SMTP response code or the Node error code; never any other text. */
function mailErrorCode(err: unknown): string {
  const e = (err ?? {}) as { responseCode?: unknown; code?: unknown };
  for (const c of [e.responseCode, e.code]) if (/^[A-Z0-9_]{1,40}$/i.test(String(c ?? ""))) return String(c);
  return "unknown";
}

function randomCode(): string {
  const n = (parseInt(randomBytes(4).toString("hex"), 16) % 900000) + 100000;
  return String(n);
}

export function handleAuthorizeVerify(req: Request, res: Response, deps: AuthRouterDeps): void {
  const f = req.body ?? {};
  const token = String(f.session ?? "");
  const sess = sessions.get(token);
  if (!sess || Date.now() - sess.created > SESSION_TTL_MS) {
    sessions.delete(token);
    res.status(200).type("html").send(page(AUTH_TEXTS.title, `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.expired}</p>`));
    return;
  }
  if (sess.email === "") {
    // Non-owner: same page text, nothing was sent, no code can ever be right.
    res.status(200).type("html").send(
      page(AUTH_TEXTS.title, `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.afterSubmit}</p>`)
    );
    return;
  }
  const rec = deps.store.getCode(sess.email);
  if (!rec || Date.now() - rec.created_at > CODE_TTL_MS) {
    if (rec) deps.store.clearCode(sess.email);
    res.status(200).type("html").send(page(AUTH_TEXTS.title, `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.expired}</p>`));
    return;
  }
  const code = String(f.code ?? "").trim();
  if (rec.attempts >= CODE_MAX_ATTEMPTS || !safeEq(rec.code_hash, sha256(`${sess.email}:${code}`))) {
    deps.store.bumpCodeAttempts(sess.email);
    if (deps.store.getCode(sess.email)!.attempts >= CODE_MAX_ATTEMPTS) {
      deps.store.clearCode(sess.email);
      res.status(200).type("html").send(page(AUTH_TEXTS.title, `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.expired}</p>`));
      return;
    }
    res.status(200).type("html").send(page(AUTH_TEXTS.title, `<h1>${AUTH_TEXTS.title}</h1><p>${AUTH_TEXTS.wrongCode}</p>`));
    return;
  }
  // Success: mint an authorization code bound to PKCE + redirect.
  const q = (req.query ?? {}) as Record<string, string>;
  const client = deps.store.getClient(q.client_id);
  if (!client || !client.redirect_uris.includes(q.redirect_uri) || !q.code_challenge) {
    deps.logRejectedRedirect(String(q.redirect_uri ?? ""));
    res.status(400).json({ error: "invalid_request" });
    return;
  }
  deps.store.clearCode(sess.email);
  sessions.delete(token);
  const authCode = randomUUID();
  deps.store.putAuthCode(sha256(authCode), {
    clientId: client.client_id,
    codeChallenge: q.code_challenge,
    redirectUri: q.redirect_uri,
    resource: q.resource ?? null,
    state: q.state ?? null,
    author: client.author
  });
  const url = new URL(q.redirect_uri);
  url.searchParams.set("code", authCode);
  if (q.state) url.searchParams.set("state", q.state);
  res.redirect(302, url.toString());
}

export function handleToken(req: Request, res: Response, deps: AuthRouterDeps): void {
  const f = req.body ?? {};
  const grant = String(f.grant_type ?? "");
  const client = deps.store.getClient(String(f.client_id ?? ""));
  if (!client) {
    res.status(400).json({ error: "invalid_client" });
    return;
  }
  const issue = (author: string) => {
    const access = randomBytes(32).toString("base64url");
    const refresh = randomBytes(32).toString("base64url");
    deps.store.putToken(sha256(access), { kind: "access", clientId: client.client_id, author, ttlMs: ACCESS_TTL_MS });
    deps.store.putToken(sha256(refresh), { kind: "refresh", clientId: client.client_id, author, ttlMs: REFRESH_TTL_MS });
    res.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: refresh,
      scope: "fitxa"
    });
  };
  if (grant === "authorization_code") {
    const hash = sha256(String(f.code ?? ""));
    const rec = deps.store.takeAuthCode(hash);
    if (!rec || rec.consumed === 1 || Date.now() - rec.created_at > AUTH_CODE_TTL_MS) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    if (rec.client_id !== client.client_id || rec.redirect_uri !== String(f.redirect_uri ?? "")) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    const verifier = String(f.code_verifier ?? "");
    const challenge = base64urlSha256(verifier);
    if (!verifier || challenge !== rec.code_challenge) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    issue(rec.author);
    return;
  }
  if (grant === "refresh_token") {
    const oldHash = sha256(String(f.refresh_token ?? ""));
    const t = deps.store.getToken(oldHash);
    if (!t || t.kind !== "refresh" || t.consumed === 1 || t.expires_at < Date.now() || t.client_id !== client.client_id) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    // Rotation: the old refresh token dies with this call (5.1).
    const newRefresh = randomBytes(32).toString("base64url");
    deps.store.consumeRefresh(oldHash, sha256(newRefresh));
    const access = randomBytes(32).toString("base64url");
    deps.store.putToken(sha256(access), { kind: "access", clientId: client.client_id, author: t.author, ttlMs: ACCESS_TTL_MS });
    deps.store.putToken(sha256(newRefresh), { kind: "refresh", clientId: client.client_id, author: t.author, ttlMs: REFRESH_TTL_MS });
    res.json({
      access_token: access,
      token_type: "Bearer",
      expires_in: Math.floor(ACCESS_TTL_MS / 1000),
      refresh_token: newRefresh,
      scope: "fitxa"
    });
    return;
  }
  res.status(400).json({ error: "unsupported_grant_type" });
}

function base64urlSha256(s: string): string {
  return createHash("sha256").update(s).digest("base64url");
}

export interface TokenInfo {
  author: string;
  clientId: string;
}

export function authenticateBearer(req: Request, deps: AuthRouterDeps): TokenInfo | null {
  const h = String(req.headers.authorization ?? "");
  if (!h.startsWith("Bearer ")) return null;
  const t = deps.store.getToken(sha256(h.slice(7)));
  if (!t || t.kind !== "access" || t.consumed === 1 || t.expires_at < Date.now()) return null;
  return { author: t.author, clientId: t.client_id };
}

export function requireAuth(deps: AuthRouterDeps) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const info = authenticateBearer(req, deps);
    if (!info) {
      res.status(401).set("WWW-Authenticate", `Bearer realm="fitxa", resource_metadata="${deps.cfg.baseUrl}/.well-known/oauth-protected-resource"`).json({ error: "unauthorized" });
      return;
    }
    (req as Request & { fitxaAuthor?: string }).fitxaAuthor = info.author;
    next();
  };
}
