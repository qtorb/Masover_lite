// MQ1-5 2: one SMTP login over TLS, used only by check-isolation.mjs.
// AUTH and QUIT; it never sends a message and never prints anything.
import net from "node:net";
import tls from "node:tls";

/** Resolves to "235" if the login is accepted; otherwise the SMTP or Node error code. */
export function smtpLogin({ host, port, user, pass, secure = port === 465, ms = 15000 }) {
  return new Promise((resolve) => {
    let sock;
    let onReply = () => {};
    let buffer = "";
    let lines = [];
    let done = false;
    const timer = setTimeout(() => end("ETIMEDOUT"), ms);
    function end(code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (sock?.writable) sock.end("QUIT\r\n");
      setTimeout(() => sock?.destroy(), 500).unref();
      resolve(String(code));
    }
    function use(s) {
      sock = s;
      buffer = "";
      lines = [];
      s.on("error", (err) => end(err.code ?? "ERROR"));
      s.on("close", () => end("ECONNRESET"));
      s.on("data", (d) => {
        buffer += d.toString("latin1");
        let i;
        while ((i = buffer.indexOf("\r\n")) >= 0) {
          const line = buffer.slice(0, i);
          buffer = buffer.slice(i + 2);
          lines.push(line);
          if (!/^\d{3}-/.test(line)) {
            const reply = { code: line.slice(0, 3), lines };
            lines = [];
            onReply(reply);
          }
        }
      });
    }
    /** Send a line (or nothing) and wait for a reply; any other code ends the login. */
    const ask = (text, expected) =>
      new Promise((next) => {
        onReply = (r) => (r.code === expected ? next(r) : end(/^\d{3}$/.test(r.code) ? r.code : "EPROTOCOL"));
        if (text !== null) sock.write(`${text}\r\n`);
      });
    const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
    const servername = net.isIP(host) ? undefined : host;

    (async () => {
      use(secure ? tls.connect({ host, port, servername }) : net.connect({ host, port }));
      await ask(null, "220");
      let hello = await ask("EHLO fitxa", "250");
      if (!secure) {
        // Never a password without TLS.
        await ask("STARTTLS", "220");
        const plain = sock;
        for (const e of ["data", "close"]) plain.removeAllListeners(e);
        use(tls.connect({ socket: plain, host, servername }));
        hello = await ask("EHLO fitxa", "250");
      }
      const auth = hello.lines.find((l) => /^250[- ]AUTH\b/i.test(l)) ?? "";
      if (/\bLOGIN\b/i.test(auth) && !/\bPLAIN\b/i.test(auth)) {
        await ask("AUTH LOGIN", "334");
        await ask(b64(user), "334");
        await ask(b64(pass), "235");
      } else {
        await ask(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`, "235");
      }
      end("235");
    })().catch((err) => end(err?.code ?? "ERROR"));
  });
}
