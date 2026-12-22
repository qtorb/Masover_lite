import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

describe("T33 isolation check script", () => {
  it("everything closed and SMTP open -> all PASS, exit 0", async () => {
    const smtp = await listener();
    const gone = await listener();
    gone.close();
    const none = join(dir, "no-such-file");
    const r = await runCheck({
      CHECK_PORTS: `${gone.port}`,
      CHECK_PATHS: none,
      CHECK_SOCKETS: `${none}.sock`,
      SMTP_HOST: "127.0.0.1",
      SMTP_PORT: `${smtp.port}`,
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
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: `${gone.port}`,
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
        "FAIL smtp",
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
