import type { EmailMessage } from './email.service';

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );

/** A plain, single-button email that reads fine with images and CSS off. */
function layout(title: string, lines: string[], button: string, url: string) {
  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#18181b">
<table role="presentation" width="100%" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;padding:32px">
<tr><td>
<p style="margin:0 0 24px;font-weight:700;font-size:18px">BitcoinDeepa Admin</p>
<h1 style="margin:0 0 16px;font-size:20px">${escape(title)}</h1>
${lines.map((l) => `<p style="margin:0 0 16px;line-height:1.5">${escape(l)}</p>`).join('\n')}
<p style="margin:24px 0"><a href="${escape(url)}" style="display:inline-block;background:#f7931a;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:8px">${escape(button)}</a></p>
<p style="margin:0;font-size:13px;color:#71717a;line-height:1.5">Or open this link: <a href="${escape(url)}" style="color:#71717a;word-break:break-all">${escape(url)}</a></p>
</td></tr></table>
</body></html>`;
  const text = [title, '', ...lines, '', `${button}: ${url}`].join('\n');
  return { html, text };
}

export function adminInviteEmail(input: {
  to: string;
  name: string;
  roleName: string;
  invitedBy: string | null;
  url: string;
  expiresAt: Date;
}): EmailMessage {
  const days = Math.round(
    (input.expiresAt.getTime() - Date.now()) / (24 * 60 * 60 * 1000),
  );
  return {
    to: input.to,
    subject: "You're invited to BitcoinDeepa Admin",
    ...layout(
      `Hi ${input.name}, you're invited`,
      [
        `${input.invitedBy ?? 'An admin'} invited you to the BitcoinDeepa admin dashboard as ${input.roleName}.`,
        `Set your password to finish. The link works once and expires in ${days} day${days === 1 ? '' : 's'}.`,
      ],
      'Accept invite',
      input.url,
    ),
  };
}

export function adminPasswordResetEmail(input: {
  to: string;
  name: string;
  url: string;
}): EmailMessage {
  return {
    to: input.to,
    subject: 'Reset your BitcoinDeepa Admin password',
    ...layout(
      'Reset your password',
      [
        `Hi ${input.name}, someone asked to reset the password of your BitcoinDeepa admin account.`,
        "The link works once and expires in 1 hour. If it wasn't you, ignore this email: your password stays the same.",
      ],
      'Reset password',
      input.url,
    ),
  };
}
