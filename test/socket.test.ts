import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fitxa-sock-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Listening TCP sockets (IPv4 and IPv6) that belong to this process. */
function ownTcpListeners(): string[] {
  const inodes = new Set<string>();
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      const m = readlinkSync(`/proc/self/fd/${fd}`).match(/^socket:\[(\d+)\]$/);
      if (m) inodes.add(m[1]);
    } catch {
      /* the fd used to read the folder is already closed */
    }
  }
  const out: string[] = [];
  for (const f of ["/proc/self/net/tcp", "/proc/self/net/tcp6"]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c[3] === "0A" && inodes.has(c[9])) out.push(c[1]);
    }
  }
  return out;
}

function healthz(socketPath: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ socketPath, path: "/healthz", agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on("error", reject);
    r.end();
  });
}

// ---- T24: the real entry point (src/index.ts) listens on the Unix socket only ----
describe("T24 Unix socket only", () => {
  it("replaces a stale socket, opens no TCP port, mode 0666, removes it on stop", async () => {
    const socket = join(dir, "fitxa.sock");
    // A socket file left behind by a process that was killed.
    const dead = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(socket)},()=>process.kill(process.pid,"SIGKILL"))`]);
    await new Promise((r) => dead.on("exit", r));
    expect(statSync(socket).isSocket()).toBe(true);

    // The control: this helper does see a TCP listener when there is one.
    const probe = net.createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    expect(ownTcpListeners().length).toBe(1);
    await new Promise((r) => probe.close(r));
    expect(ownTcpListeners()).toEqual([]);

    vi.stubEnv("FITXA_SOCKET", socket);
    vi.stubEnv("FITXA_DB", join(dir, "data", "fitxa.db"));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const before = process.listeners("SIGTERM");
    try {
      await import("../src/index.js");
      await vi.waitFor(() => expect(statSync(socket).mode & 0o777).toBe(0o666), { timeout: 5000 });
      expect(await healthz(socket)).toBe(200);
      expect(ownTcpListeners()).toEqual([]);
      const stop = process.listeners("SIGTERM").filter((l) => !before.includes(l));
      expect(stop.length).toBe(1);
      (stop[0] as () => void)();
      await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 5000 });
      expect(existsSync(socket)).toBe(false);
    } finally {
      for (const sig of ["SIGTERM", "SIGINT"] as const) {
        for (const l of process.listeners(sig)) if (!before.includes(l)) process.removeListener(sig, l);
      }
      exit.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("the default socket path is /run/fitxa/fitxa.sock and there is no TCP setting", async () => {
    const { loadConfig } = await import("../src/config.js");
    expect(loadConfig({}).socketPath).toBe("/run/fitxa/fitxa.sock");
    expect(loadConfig({ FITXA_SOCKET: "" }).socketPath).toBe("/run/fitxa/fitxa.sock");
    for (const f of ["src/config.ts", "src/index.ts", ".env.example"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/FITXA_BIND|FITXA_PORT|127\.0\.0\.1|0\.0\.0\.0/);
    }
  });
});

// ---- T33: scripts/check-isolation.mjs ----
/** Runs the script with fake `id` and `journalctl` commands. */
function runCheck(
  env: Record<string, string>,
  fake: { groups?: string; journal?: string } = {}
): Promise<{ code: number | null; lines: string[]; stderr: string }> {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [cmd, out] of [["id", fake.groups ?? "fitxa"], ["journalctl", fake.journal ?? ""]]) {
    writeFileSync(join(bin, cmd), `#!/bin/sh\necho "${out}"\n`, { mode: 0o755 });
  }
  return new Promise((resolve) => {
    const p: ChildProcess = spawn(process.execPath, ["scripts/check-isolation.mjs"], { env: { PATH: bin, ...env } });
    let out = "";
    let stderr = "";
    p.stdout!.on("data", (d) => (out += d));
    p.stderr!.on("data", (d) => (stderr += d));
    p.on("close", (code) => resolve({ code, lines: out.trim().split("\n"), stderr }));
  });
}
async function listener(path?: string): Promise<{ port: number; close: () => void }> {
  const s = net.createServer((c) => c.destroy());
  await new Promise<void>((r) => (path ? s.listen(path, r) : s.listen(0, "127.0.0.1", r)));
  return { port: path ? 0 : (s.address() as net.AddressInfo).port, close: () => s.close() };
}

const SMTP_USER = "sender@example.test";
const SMTP_PASS = "p4ss-of-the-test";
/** A fake mail server with a certificate made for this run. AUTH answers `answer`. */
async function smtpServer(answer: string, opts: { implicit?: boolean; mechs?: string } = {}) {
  const keyFile = join(dir, "key.pem");
  const ca = join(dir, "cert.pem");
  execFileSync(
    "openssl",
    ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", keyFile, "-out", ca],
    { stdio: "ignore" }
  );
  const secureContext = tls.createSecureContext({ key: readFileSync(keyFile), cert: readFileSync(ca) });
  const got: string[] = []; // every line received, "tls " in front if it came encrypted
  const talk = (sock: net.Socket, secure: boolean) => {
    let buffer = "";
    let login = 0;
    sock.on("error", () => undefined);
    sock.on("data", (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        got.push((secure ? "tls " : "") + line);
        if (login > 0) sock.write(++login === 3 ? `${answer} x\r\n` : "334 UGFzc3dvcmQ6\r\n");
        else if (line.startsWith("EHLO")) sock.write(`250-fake\r\n250 ${secure ? `AUTH ${opts.mechs ?? "PLAIN LOGIN"}` : "STARTTLS"}\r\n`);
        else if (line === "STARTTLS") {
          sock.removeAllListeners("data");
          sock.write("220 go\r\n");
          talk(new tls.TLSSocket(sock, { isServer: true, secureContext }), true);
        } else if (line === "AUTH LOGIN") {
          login = 1;
          sock.write("334 VXNlcm5hbWU6\r\n");
        } else if (line.startsWith("AUTH PLAIN")) sock.write(`${answer} x\r\n`);
        else if (line === "QUIT") sock.end("221 bye\r\n");
        else sock.write("500 no\r\n");
        if (login === 3) login = 0;
      }
    });
  };
  const s = net.createServer((c) => {
    const sock = opts.implicit ? new tls.TLSSocket(c, { isServer: true, secureContext }) : c;
    talk(sock, Boolean(opts.implicit));
    sock.write("220 fake\r\n");
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return { port: (s.address() as net.AddressInfo).port, ca, got, close: () => s.close() };
}
const PLAIN = `AUTH PLAIN ${Buffer.from(`\0${SMTP_USER}\0${SMTP_PASS}`).toString("base64")}`;
const smtpEnv = (smtp: { port: number; ca?: string }) => ({
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: `${smtp.port}`,
  SMTP_USER,
  SMTP_PASS,
  ...(smtp.ca ? { NODE_EXTRA_CA_CERTS: smtp.ca } : {})
});
const smtpLine = (r: { lines: string[] }) => r.lines.filter((l) => l.includes("smtp"));

describe("T33 isolation check script", () => {
  it("smtp: 235 -> PASS, 535 -> FAIL smtp 535; login under TLS, then QUIT, nothing else", async () => {
    for (const [answer, line] of [["235", "PASS smtp"], ["535", "FAIL smtp 535"]]) {
      const smtp = await smtpServer(answer);
      const r = await runCheck(smtpEnv(smtp));
      smtp.close();
      expect(smtpLine(r)).toEqual([line]);
      expect(smtp.got).toEqual(["EHLO fitxa", "STARTTLS", "tls EHLO fitxa", `tls ${PLAIN}`, "tls QUIT"]);
      expect(r.stderr).toBe("");
      expect(r.lines.join()).not.toMatch(/@|p4ss/);
    }
  });

  it("smtp: TLS from the first byte (port 465), and AUTH LOGIN", async () => {
    // The port decides in the script; a test cannot open 465, so it calls the login itself.
    const run = (port: number, ca: string) =>
      new Promise<string>((resolve) => {
        const code = `import { smtpLogin } from "./scripts/smtp-login.mjs";
          console.log(await smtpLogin({ host: "127.0.0.1", port: ${port}, user: "${SMTP_USER}", pass: "${SMTP_PASS}", secure: true }));`;
        const p = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { NODE_EXTRA_CA_CERTS: ca } });
        let out = "";
        p.stdout.on("data", (d) => (out += d));
        p.on("close", () => resolve(out.trim()));
      });
    for (const answer of ["235", "535"]) {
      const plain = await smtpServer(answer, { implicit: true });
      expect(await run(plain.port, plain.ca)).toBe(answer);
      plain.close();
      expect(plain.got).toEqual(["tls EHLO fitxa", `tls ${PLAIN}`, "tls QUIT"]);
      const login = await smtpServer(answer, { implicit: true, mechs: "LOGIN" });
      expect(await run(login.port, login.ca)).toBe(answer);
      login.close();
      const b64 = (s: string) => Buffer.from(s).toString("base64");
      expect(login.got).toEqual(["tls EHLO fitxa", "tls AUTH LOGIN", `tls ${b64(SMTP_USER)}`, `tls ${b64(SMTP_PASS)}`, "tls QUIT"]);
    }
  });

  it("smtp: a certificate that is not trusted -> FAIL, and the password is never sent", async () => {
    const smtp = await smtpServer("235");
    const r = await runCheck(smtpEnv({ port: smtp.port }));
    smtp.close();
    expect(smtpLine(r)).toEqual(["FAIL smtp DEPTH_ZERO_SELF_SIGNED_CERT"]);
    expect(smtp.got.join()).not.toContain("AUTH");
  });

  it("everything closed and SMTP login accepted -> all PASS, exit 0", async () => {
    const smtp = await smtpServer("235");
    const gone = await listener();
    gone.close();
    const none = join(dir, "no-such-file");
    const r = await runCheck({
      CHECK_PORTS: `${gone.port}`,
      CHECK_PATHS: none,
      CHECK_SOCKETS: `${none}.sock`,
      ...smtpEnv(smtp),
      FITXA_PUBLIC_HOST: "127.0.0.1"
    });
    smtp.close();
    expect(r).toEqual({
      code: 0,
      stderr: "",
      lines: [
        `PASS local ${gone.port}`,
        "PASS public 443",
        "PASS smtp",
        `PASS read ${none}`,
        `PASS socket ${none}.sock`,
        "PASS groups",
        "PASS journal"
      ]
    });
  });

  it("anything open, or no SMTP -> FAIL, exit 1", async () => {
    const open = await listener();
    const gone = await listener();
    gone.close();
    const file = join(dir, "file");
    const folder = join(dir, "folder");
    const sock = join(dir, "db.sock");
    writeFileSync(file, "x");
    mkdirSync(folder);
    const unix = await listener(sock);
    const r = await runCheck(
      {
        CHECK_PORTS: `${gone.port}, ${open.port}`,
        CHECK_PATHS: `${file},${folder}`,
        CHECK_SOCKETS: sock,
        ...smtpEnv(gone),
        FITXA_PUBLIC_HOST: "127.0.0.1"
      },
      { groups: "fitxa systemd-journal", journal: "a line of the journal" }
    );
    open.close();
    unix.close();
    expect(r).toEqual({
      code: 1,
      stderr: "",
      lines: [
        `PASS local ${gone.port}`,
        `FAIL local ${open.port}`,
        "PASS public 443",
        "FAIL smtp ECONNREFUSED",
        `FAIL read ${file}`,
        `FAIL read ${folder}`,
        `FAIL socket ${sock}`,
        "FAIL groups",
        "FAIL journal"
      ]
    });
  });

  it("the adm group is a FAIL too", async () => {
    expect((await runCheck({}, { groups: "fitxa adm" })).lines).toContain("FAIL groups");
  });

  it("a missing setting or command is a FAIL, not a skipped check", async () => {
    const r = await runCheck({ PATH: join(dir, "nothing") });
    expect(r).toEqual({
      code: 1,
      stderr: "",
      lines: ["FAIL local", "FAIL public 443", "FAIL smtp", "FAIL read", "FAIL socket", "FAIL groups", "FAIL journal"]
    });
  });
});
