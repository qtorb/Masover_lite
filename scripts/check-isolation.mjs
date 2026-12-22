// MQ1-4 1.3: is Fitxa really closed? Run by fitxa-check.service, inside the same
// isolation as fitxa.service. One line per check, "PASS <check>" or "FAIL <check>"
// (smtp adds its error code); exit code 0 only if every check passes. Not used by
// the server itself.
import { execFileSync } from "node:child_process";
import { closeSync, constants, openSync, readdirSync } from "node:fs";
import net from "node:net";
import { userInfo } from "node:os";
import { smtpLogin } from "./smtp-login.mjs";

const list = (v) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** True if a TCP connection opens within the time given. */
function connects(host, port, ms) {
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return Promise.resolve(false);
  return opens({ host, port }, ms);
}

/** True if the connection (TCP, or a Unix socket with { path }) opens within the time given. */
function opens(target, ms) {
  return new Promise((resolve) => {
    const sock = net.connect(target);
    const end = (ok) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => end(false), ms);
    sock.on("connect", () => end(true));
    sock.on("error", () => end(false));
  });
}

/** True if the path can be listed (folder) or opened for reading (file). */
function readable(path) {
  try {
    readdirSync(path);
    return true;
  } catch {
    /* not a folder, or closed */
  }
  try {
    closeSync(openSync(path, constants.O_RDONLY | constants.O_NONBLOCK));
    return true;
  } catch {
    return false;
  }
}

/** Standard output of a system command, or null if it could not run. */
function output(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 });
  } catch (err) {
    // journalctl may end with an error when it finds nothing; it did run.
    return typeof err.status === "number" ? String(err.stdout ?? "") : null;
  }
}

/** True if this user is in neither of the groups that can read the system journal. */
function outsideJournalGroups() {
  const groups = output("id", ["-Gn", userInfo().username])?.trim().split(/\s+/).filter(Boolean) ?? [];
  return groups.length > 0 && !groups.includes("systemd-journal") && !groups.includes("adm");
}

const { CHECK_PORTS, CHECK_PATHS, CHECK_SOCKETS, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, FITXA_PUBLIC_HOST } = process.env;
const ports = list(CHECK_PORTS);
const paths = list(CHECK_PATHS);
const sockets = list(CHECK_SOCKETS);

// A missing setting is a FAIL, never a check that silently does not run.
const checks = [
  ...(ports.length === 0 ? [["local", false]] : []),
  ...ports.map((p) => [
    `local ${p}`,
    /^\d+$/.test(p) && Number(p) >= 1 && Number(p) <= 65535
      ? connects("127.0.0.1", Number(p), 3000).then((ok) => !ok)
      : false
  ]),
  ["public 443", FITXA_PUBLIC_HOST ? connects(FITXA_PUBLIC_HOST, 443, 3000).then((ok) => !ok) : false],
  // MQ1-5 2: a real login (nothing is sent). PASS only if the server answers 235.
  [
    "smtp",
    SMTP_HOST && Number(SMTP_PORT) && SMTP_USER && SMTP_PASS
      ? smtpLogin({ host: SMTP_HOST, port: Number(SMTP_PORT), user: SMTP_USER, pass: SMTP_PASS }).then(
          (code) => code === "235" || { code }
        )
      : false
  ],
  ...(paths.length === 0 ? [["read", false]] : []),
  ...paths.map((p) => [`read ${p}`, !readable(p)]),
  ...(sockets.length === 0 ? [["socket", false]] : []),
  ...sockets.map((p) => [`socket ${p}`, p.startsWith("/") ? opens({ path: p }, 3000).then((ok) => !ok) : false]),
  ["groups", outsideJournalGroups()],
  ["journal", output("journalctl", ["-q", "-n", "1", "-o", "cat", "-u", "caddy"])?.trim() === ""]
];

let failed = false;
for (const [name, result] of checks) {
  const value = await result;
  const ok = value === true;
  if (!ok) failed = true;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${value?.code ? ` ${value.code}` : ""}`);
}
process.exitCode = failed ? 1 : 0;
