import type { Response } from 'express';
import { escapeHtml } from '../../common/escape-html';

/**
 * Shown when a Mini App's CeyPass connect link opens in the phone's browser,
 * before anything goes to CeyPass. That browser can't be told apart from
 * somebody else's, so the person in it must see whose Telegram account they
 * are connecting and press Continue: sent to another person who is signed in
 * to CeyPass, the link would otherwise connect them without a word.
 * No scripts, never framed (a hidden page could be clicked through).
 */
export function sendConnectConfirmPage(
  res: Response,
  params: { telegram: string; continueUrl: string },
): void {
  res.status(200).set({
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy':
      "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  }).send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Connect CeyPass · Bitcoin Deepa</title>
<style>
:root{color-scheme:light dark}
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,sans-serif}
main{max-width:22rem;padding:1.5rem;text-align:center}
h1{font-size:1.25rem;margin:0 0 .75rem}
.who{font-weight:600;overflow-wrap:anywhere}
a{display:block;margin:1.5rem 0 1rem;padding:.85rem;border-radius:.75rem;background:#f7931a;color:#111;font-weight:600;text-decoration:none}
small{opacity:.75}
</style>
</head>
<body>
<main>
<h1>Connect CeyPass to this Telegram account?</h1>
<p class="who">${escapeHtml(params.telegram)}</p>
<a href="${escapeHtml(params.continueUrl)}">Yes, this is my Telegram</a>
<small>Not yours, or did somebody send you this link? Close this page: they could get into your account.</small>
</main>
</body>
</html>`);
}
