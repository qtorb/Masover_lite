import express, { type Express, type Request, type Response } from "express";
import type { FitxaConfig } from "./config.js";
import type { Mailer } from "./mailer.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer, SessionRegistry } from "./mcp.js";
import {
  handleAuthorizeGet,
  handleAuthorizePost,
  handleAuthorizeVerify,
  handleRegister,
  handleToken,
  requireAuth,
  type AuthRouterDeps
} from "./auth.js";
import type { Store } from "./store.js";

export const MAX_BODY_BYTES = 32 * 1024; // 32 KB (5.4 limits)

export interface AppDeps {
  store: Store;
  cfg: FitxaConfig;
  mailer: Mailer;
  rejectedRedirects: string[];
}

export function createApp(deps: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");

  const authDeps: AuthRouterDeps = {
    store: deps.store,
    cfg: deps.cfg,
    mailer: deps.mailer,
    logRejectedRedirect: (value: string) => {
      deps.rejectedRedirects.push(value);
      // Section 5.1: log the exact value and STOP (report to Albert before any use).
      console.error(`REJECTED_REDIRECT_URI ${value}`);
    }
  };

  // ---- OAuth metadata (RFC 8414 / RFC 9728) ----
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json({
      issuer: deps.cfg.baseUrl,
      registration_endpoint: `${deps.cfg.baseUrl}/register`,
      authorization_endpoint: `${deps.cfg.baseUrl}/authorize`,
      token_endpoint: `${deps.cfg.baseUrl}/token`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"]
    });
  });
  // MQ1-6: also at the path form of RFC 9728 (resource path /mcp), which some clients ask for first.
  app.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) => {
    res.json({
      resource: `${deps.cfg.baseUrl}/mcp`,
      authorization_servers: [deps.cfg.baseUrl]
    });
  });

  // ---- OAuth endpoints ----
  app.post("/register", express.json({ limit: MAX_BODY_BYTES }), (req, res) =>
    handleRegister(req, res, authDeps)
  );
  app.get("/authorize", (req, res) => void handleAuthorizeGet(req, res, authDeps));
  app.post(
    "/authorize",
    express.urlencoded({ extended: false, limit: MAX_BODY_BYTES }),
    (req, res) => void handleAuthorizePost(req, res, authDeps)
  );
  app.post(
    "/authorize/verify",
    express.urlencoded({ extended: false, limit: MAX_BODY_BYTES }),
    (req, res) => handleAuthorizeVerify(req, res, authDeps)
  );
  app.post("/token", express.urlencoded({ extended: false, limit: MAX_BODY_BYTES }), (req, res) =>
    handleToken(req, res, authDeps)
  );

  // ---- MCP endpoint (Streamable HTTP), one per connection ----
  const registry = new SessionRegistry();
  app.post(
    "/mcp",
    requireAuth(authDeps),
    express.json({ limit: MAX_BODY_BYTES }),
    async (req: Request, res: Response) => {
      const author = (req as Request & { fitxaAuthor?: string }).fitxaAuthor ?? "";
      try {
        const sessionId = req.headers["mcp-session-id"] as string | undefined;
        // A6 (MQ1-2): a session belongs to the author that created it. Another
        // token must not reuse it. Unknown session + session header -> fresh handling.
        if (sessionId) {
          const owner = registry.authorOf(sessionId);
          if (owner !== undefined && owner !== author) {
            res.status(401).json({ error: "unauthorized" });
            return;
          }
        }
        let transport = registry.get(sessionId);
        if (!transport) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => registry.newId(),
            onsessioninitialized: (id: string) => registry.add(id, transport!, author)
          });
          const mcp = createMcpServer(deps.store, deps.cfg, author);
          await mcp.connect(transport);
        }
        await transport.handleRequest(req, res, req.body);
      } catch (err) {
        if (!res.headersSent) res.status(400).json({ error: "bad_request" });
        void err;
      }
    }
  );

  // MQ1-6: without a valid token, the same 401 as POST, so a client that starts with
  // GET learns that sign-in is needed. With one, 405: there is no GET stream.
  app.get("/mcp", requireAuth(authDeps), (_req, res) => res.status(405).set("Allow", "POST").end());
  app.delete("/mcp", (_req, res) => res.status(405).end());

  app.get("/healthz", (_req, res) => res.json({ ok: true }));

  return app;
}
