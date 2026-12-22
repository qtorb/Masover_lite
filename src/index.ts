import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createMailer } from "./mailer.js";
import { Store } from "./store.js";

const cfg = loadConfig();

const store = new Store(cfg.dbPath);
const app = createApp({ store, cfg, mailer: createMailer(cfg), rejectedRedirects: [] });

// MQ1-4 1.1: a Unix socket only, never TCP. A socket file left by a crash is
// removed first; anything else at that path is left alone and listen() fails.
if (lstatSync(cfg.socketPath, { throwIfNoEntry: false })?.isSocket()) rmSync(cfg.socketPath);

const server = app.listen(cfg.socketPath, (err?: Error) => {
  if (err) throw err;
  // Caddy runs as another user. Sign-in still protects every route.
  chmodSync(cfg.socketPath, 0o666);
  console.log(`fitxa listening on ${cfg.socketPath}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.close(() => {
      rmSync(cfg.socketPath, { force: true });
      store.close();
      process.exit(0);
    });
  });
}
