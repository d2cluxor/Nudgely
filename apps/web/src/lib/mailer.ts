/**
 * System email (sign-up verification, password reset, invitations) — not merchant marketing
 * email, which goes through the EmailProvider port (doc 04 §10) per workspace.
 * Resend over HTTPS when RESEND_API_KEY is set (SES vs Resend is open: OD-18; swap here).
 * Without it: development prints to the server log; production refuses rather than pretending.
 */
export interface SystemMail {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface SystemMailer {
  readonly configured: boolean;
  send(mail: SystemMail): Promise<void>;
}

export class ResendMailer implements SystemMailer {
  readonly configured = true;
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(mail: SystemMail): Promise<void> {
    const res = await this.fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: this.from,
        to: [mail.to],
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // Never echo the response body or key into errors/logs; the status is enough to debug.
    if (!res.ok) throw new Error(`Resend rejected the email (HTTP ${res.status})`);
  }
}

export class LogMailer implements SystemMailer {
  readonly configured = false;
  constructor(private readonly production: boolean) {}

  async send(mail: SystemMail): Promise<void> {
    if (this.production)
      throw new Error('System email is not configured (set RESEND_API_KEY and MAIL_FROM)');
    console.info(`[mail] to=${mail.to} subject="${mail.subject}"\n${mail.text}`);
  }
}

let instance: SystemMailer | undefined;

export function mailer(): SystemMailer {
  instance ??=
    process.env.RESEND_API_KEY && process.env.MAIL_FROM
      ? new ResendMailer(process.env.RESEND_API_KEY, process.env.MAIL_FROM)
      : new LogMailer(process.env.NODE_ENV === 'production');
  return instance;
}
