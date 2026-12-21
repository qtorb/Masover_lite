// A7 (MQ1-2): Fitxa database backup without the sqlite3 binary.
// Run by fitxa-backup.service as user fitxa. Keeps the 7 most recent copies.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3");

const DB = process.env.FITXA_DB ?? "/var/lib/fitxa/fitxa.db";
const DIR = process.env.FITXA_BACKUP_DIR ?? "/var/lib/fitxa/backup";
const KEEP = 7;

fs.mkdirSync(DIR, { recursive: true });
const ts = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "");
const dest = path.join(DIR, `fitxa-${ts}.db`);
const db = new Database(DB, { readonly: true });
try {
  await db.backup(dest);
} finally {
  db.close();
}
const files = fs
  .readdirSync(DIR)
  .filter((f) => f.startsWith("fitxa-") && f.endsWith(".db"))
  .sort()
  .reverse();
for (const old of files.slice(KEEP)) fs.rmSync(path.join(DIR, old));
console.log(`backup ok: ${dest} (${files.length > KEEP ? KEEP : files.length} copies kept)`);
