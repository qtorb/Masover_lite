import nodemailer, { type Transporter } from "nodemailer";
import type { FitxaConfig } from "./config.js";
import { EMAIL_BODY, EMAIL_SUBJECT } from "./texts.js";

export interface Mailer {
  sendCode(email: string, code: string): Promise<void>;
}

/** The only outgoing network connection in Fitxa (R1): SMTP, host = SMTP_HOST. */
export function createMailer(cfg: FitxaConfig, override?: Transporter): Mailer {
  const transporter =
    override ??
    nodemailer.createTransport({
      host: cfg.smtp.host,
      port: cfg.smtp.port,
      secure: cfg.smtp.port === 465,
      auth: { user: cfg.smtp.user, pass: cfg.smtp.pass }
    });
  return {
    async sendCode(email: string, code: string): Promise<void> {
      await transporter.sendMail({
        from: cfg.smtp.from,
        to: email,
        subject: EMAIL_SUBJECT.replace("{code}", code),
        text: EMAIL_BODY.replace("{code}", code)
      });
    }
  };
}
