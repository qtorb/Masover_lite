export interface FitxaConfig {
  ownerEmail: string;
  smtp: {
    host: string;
    port: number;
    user: string;
    pass: string;
    from: string;
  };
  baseUrl: string;
  bind: string;
  port: number;
  dbPath: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): FitxaConfig {
  const port = Number(env.FITXA_PORT ?? "8790");
  return {
    ownerEmail: (env.OWNER_EMAIL ?? "").trim().toLowerCase(),
    smtp: {
      host: env.SMTP_HOST ?? "",
      port: Number(env.SMTP_PORT ?? "587"),
      user: env.SMTP_USER ?? "",
      pass: env.SMTP_PASS ?? "",
      from: env.MAIL_FROM ?? env.SMTP_USER ?? ""
    },
    baseUrl: (env.FITXA_BASE_URL ?? "https://fitxa.masover.tech").replace(/\/+$/, ""),
    bind: env.FITXA_BIND ?? "127.0.0.1",
    port,
    dbPath: env.FITXA_DB ?? "/var/lib/fitxa/fitxa.db"
  };
}
