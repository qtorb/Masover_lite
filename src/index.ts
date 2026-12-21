import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createMailer } from "./mailer.js";
import { Store } from "./store.js";

const cfg = loadConfig();
mkdirSync(dirname(cfg.dbPath), { recursive: true });

const store = new Store(cfg.dbPath);
const app = createApp({ store, cfg, mailer: createMailer(cfg), rejectedRedirects: [] });

// Section 4: loopback only. Never a public interface.
const server = app.listen(cfg.port, cfg.bind, () => {
  console.log(`fitxa listening on http://${cfg.bind}:${cfg.port}`);
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.close(() => {
      store.close();
      process.exit(0);
    });
  });
}
