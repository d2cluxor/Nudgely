import type { SystemMail } from './mailer';

/** Plain, accessible transactional emails. Every interpolated value is HTML-escaped. */
export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
}

function layout(
  heading: string,
  paragraphs: string[],
  cta: { label: string; url: string },
  footer: string,
): string {
  const p = paragraphs.map((t) => `<p style="margin:0 0 16px">${escapeHtml(t)}</p>`).join('');
  return `<!doctype html><html lang="en"><body style="margin:0;background:#f8fafc;font-family:Inter,Arial,sans-serif;color:#0f172a">
<div style="max-width:520px;margin:0 auto;padding:32px 24px">
<p style="color:#4338ca;font-weight:600;font-size:18px;margin:0 0 24px">Nudgely</p>
<div style="background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:24px">
<h1 style="font-size:22px;line-height:30px;margin:0 0 16px">${escapeHtml(heading)}</h1>${p}
<p style="margin:24px 0"><a href="${escapeHtml(cta.url)}" style="background:#4338ca;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:600;display:inline-block">${escapeHtml(cta.label)}</a></p>
<p style="font-size:13px;color:#475569;margin:0">Or paste this link into your browser:<br><span style="word-break:break-all">${escapeHtml(cta.url)}</span></p>
</div><p style="font-size:13px;color:#475569;margin:16px 0 0">${escapeHtml(footer)}</p></div></body></html>`;
}

export function inviteEmail(input: {
  to: string;
  workspaceName: string;
  inviterEmail: string;
  role: string;
  url: string;
}): SystemMail {
  const lines = [
    `${input.inviterEmail} invited you to join ${input.workspaceName} on Nudgely as ${input.role}.`,
    'Sign in or create an account with this email address to accept. The link works once and expires in 7 days.',
  ];
  const footer = "If you weren't expecting this, you can ignore this email.";
  return {
    to: input.to,
    subject: `Join ${input.workspaceName} on Nudgely`,
    text: `${lines.join('\n\n')}\n\nAccept: ${input.url}\n\n${footer}`,
    html: layout(
      `Join ${input.workspaceName}`,
      lines,
      { label: 'Accept invitation', url: input.url },
      footer,
    ),
  };
}

export function verifyEmail(input: { to: string; url: string }): SystemMail {
  const lines = [
    'Confirm this is your email address. You need a verified email before connecting WhatsApp or sending messages.',
  ];
  const footer = "If you didn't create a Nudgely account, ignore this email.";
  return {
    to: input.to,
    subject: 'Confirm your email for Nudgely',
    text: `${lines[0]}\n\nConfirm: ${input.url}\n\n${footer}`,
    html: layout('Confirm your email', lines, { label: 'Confirm email', url: input.url }, footer),
  };
}

export function resetPasswordEmail(input: { to: string; url: string }): SystemMail {
  const lines = [
    'Someone asked to reset the password for your Nudgely account. The link expires in 30 minutes and signs you out everywhere.',
  ];
  const footer = "If this wasn't you, ignore this email — your password stays the same.";
  return {
    to: input.to,
    subject: 'Reset your Nudgely password',
    text: `${lines[0]}\n\nReset: ${input.url}\n\n${footer}`,
    html: layout(
      'Reset your password',
      lines,
      { label: 'Choose a new password', url: input.url },
      footer,
    ),
  };
}
