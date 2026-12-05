import nodemailer from 'nodemailer';
import { config } from '../config.js';

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailProvider {
  send(message: EmailMessage): Promise<void>;
}

export interface SmtpConfigInput {
  nodeEnv: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpRequireTls: boolean;
  smtpUser: string;
  smtpPass: string;
}

export function createSmtpTransportOptions(cfg: SmtpConfigInput) {
  const isProd = cfg.nodeEnv === 'production';
  if (isProd) {
    if (!cfg.smtpHost || cfg.smtpHost.toLowerCase() === 'mailhog') {
      throw new Error('SMTP_HOST must be configured to a valid mail server in production (MailHog is not permitted)');
    }
    if (!cfg.smtpSecure && !cfg.smtpRequireTls) {
      throw new Error(
        'TLS is required for SMTP in production (set SMTP_SECURE=true for implicit TLS or SMTP_REQUIRE_TLS=true for STARTTLS)'
      );
    }
  }

  return {
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpSecure,
    requireTLS: cfg.smtpRequireTls,
    tls: isProd ? { minVersion: 'TLSv1.2' as const, rejectUnauthorized: true } : undefined,
    connectionTimeout: 3000,
    greetingTimeout: 3000,
    socketTimeout: 5000,
    auth:
      cfg.smtpUser && cfg.smtpPass
        ? { user: cfg.smtpUser, pass: cfg.smtpPass }
        : undefined
  };
}

class SmtpEmailProvider implements EmailProvider {
  private transporter: ReturnType<typeof nodemailer.createTransport> | null;

  constructor() {
    if (config.nodeEnv === 'production' && !config.smtpHost) {
      this.transporter = null;
      return;
    }
    this.transporter = nodemailer.createTransport(createSmtpTransportOptions(config));
  }

  async send(message: EmailMessage): Promise<void> {
    if (!this.transporter) {
      console.warn(`Email delivery skipped to ${message.to}: SMTP_HOST is not configured`);
      return;
    }
    try {
      await this.transporter.sendMail({
        from: config.smtpFrom,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html
      });
    } catch (err) {
      // Log without leaking tokens or secrets
      console.warn(`Email delivery failed to ${message.to}:`, (err as Error).message);
    }
  }
}

export const emailProvider: EmailProvider = new SmtpEmailProvider();
