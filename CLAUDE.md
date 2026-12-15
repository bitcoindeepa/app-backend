# BitcoinDeepa DCA Telegram Mini App Backend

## Project Overview

This is a NestJS-based backend service for the BitcoinDeepa DCA (Dollar Cost Averaging) Telegram Mini App. The application enables users to create Bitcoin DCA subscriptions through Telegram authentication and PayHere payment integration.

**Key Technologies:**
- Framework: NestJS with TypeScript
- Database: PostgreSQL with Knex.js ORM
- Authentication: server-side sessions (`user_session`), from Telegram Mini App initData (Mini App), or Sign in with CeyPass / a passkey (web)
- Payment Gateway: PayHere (Sri Lankan payment processor)
- Bitcoin Integration: BTC/LKR = Ceylon Cash BTC/USD × CeyPay USDT/LKR (buy, DCA, sell, wallet)
- Time Management: dayjs for date/time operations
- Development: bun (package manager; app runs on Node), ESLint, Prettier

## Architecture & Module Structure

### Core Modules

1. **Auth Module** (`src/modules/auth/`). `AuthModule` = who is calling (sessions, guard, verifiers; import it to use the guard). `LoginModule` = the `/auth/*` routes (it also needs the P2P relay, so it's separate to avoid an import cycle)
   - **Sessions** (`session.service.ts`, table `user_session`): a 32-byte random token (base64url) given to the client once; only its SHA-256 is stored. `web`: 30 days idle (slid at most once a day) / 180 days absolute. `miniapp`: 24 h idle (slid at most hourly) / 7 days absolute. Revoked by `POST /auth/logout` (this one) and `POST /auth/logout-all` (every device). A daily cron (`session-cleanup.service.ts`, one instance via Redis claim) deletes expired sessions and passkey login attempts
   - **Web Telegram login removed**: the browser is Sign in with CeyPass + passkey only. `GET /auth/telegram/start` and `GET /auth/telegram/callback` (old links, bookmarks, Telegram sending a browser back) only clear the old `tg_attempt` cookie and redirect to `APP_URL/?login_error=telegram_web_login_removed`; nothing is verified or created. `telegram-oidc.service.ts` is gone (`safeReturnTo`, `LoginError` and `LOGIN_ATTEMPT_TTL_MS` live in `login-redirect.ts`). The `telegram_login_attempt` table is no longer written or cleaned (drop it in a later release); `user.telegram_sub` stays as written. The legacy `POST /auth/telegram-oidc` JWT path is unchanged (it can't spend: `relogin_required`)
   - **Sign in with CeyPass** (`ceypass-oidc.service.ts`, the shared Ceylon Cash account at `CEYPASS_URL`, default pass.ceylon.cash): an OIDC redirect flow (authorization code + PKCE S256) as a public client (PKCE, no secret; off until `CEYPASS_CLIENT_ID` is set). `GET /auth/ceypass/start?return_to=` keeps the attempt (state, PKCE verifier, return path, `link_user_id` when connecting, 10 min expiry) only in the `ceypass_attempt` cookie, sealed with AES-256-GCM under a key derived (HKDF) from `BETTER_AUTH_SECRET` (a per-process key without it, dev only); no table → CeyPass consent page (scope `openid contact`) → `GET /auth/ceypass/callback` clears the cookie, opens it (altered/missing/expired = `attempt_expired`), checks the state, exchanges the code (single use at CeyPass, so a replayed cookie gets nowhere), and verifies the ID token (CeyPass JWKS at `<CEYPASS_URL>/api/auth/jwks`, fetched with `fetch` and kept 10 min, refetched once for an unknown key; `iss` = `<CEYPASS_URL>/api/auth`, `aud` = client ID, EdDSA/ES256/RS256). The member is the token's **`link_id`** (`lnk_...`, CeyPass's per-app id; never `sub`): the member whose `user.ceypass_link_id` it is, else a new member without Telegram (`user.id` = `account_id` = a new v4 UUID) with **no wallet**: none is ever made silently (the app's "Set up your wallet": Link Telegram, or Use a web wallet = `POST /wallets/web`; until then money actions answer 409 `wallet_required`). **Telegram wallet offers**: the browser sign-in also asks for scope `telegram` (CeyPass must allow it for our client first, or it refuses the sign-in with `invalid_scope`) (`ceypassWebScopes`; never the Mini App check, CeyPass doesn't offer it there). Linked Telegram accounts are never added without asking: `GET /wallets/telegram-offers` (web only, 400 `web_only`; `TelegramOffersService`) reads them live (`GET /v1/user` `telegram`, cached 10 min per member; `[]` when CeyPass is off or down, or the link is dead) and answers `{ offers: [{ telegram_id, username }] }`, the ones that could become a wallet where nothing is lost (`CeyPassSwitchoverService.offersFor`, reads only): another member holding nothing and no live CeyPass link (adding retires it into this one); nobody here but the bot has a wallet for it (`getUserBalance` succeeds; nothing else can make one without that account's Telegram login). Never offered: already theirs, one holding data, one linked to another CeyPass account. The bot is asked about every account at once (one 3 s limit in all). `POST /wallets/telegram-offers/:telegramId/add` asks CeyPass again (still linked, else 404 `offer_not_found`; down: 503 `ceypass_unavailable`), runs the same checks (`attachOffered`; can't: 404 `offer_not_found`), adds it, DMs that Telegram account (`TelegramLoggerService.notifyTelegram`, best effort) and drops the cache. A member without Telegram takes the first one added as `telegram_id`. "Not now" is the app's own (per browser). CeyPass's `user.updated` webhook with `changed: "telegram"` (a Telegram account linked or removed) drops the cache (`CeyPassEventsService` handlers now get the event's `data`). Then a `web` session cookie (the browser's previous session revoked). **Connecting** CeyPass to a signed-in member (a CeyPass account that can sign in as them from then on) is `POST /auth/ceypass/connect { return_to }` → `{ url }`: a web session (403 `web_session_required`), unlocked (`PasskeyUnlockedGuard`, 403 `passkey_required`), with the cookie Origin check of a POST; it seals the attempt with `link_user_id` and the app sends the browser to `url`. The callback checks this browser's session again (web, still this member, else `signed_out`; locked, `passkey_required`) before saving `ceypass_link_id`, then DMs the member. The session goes on unchanged. Members can't disconnect it (CeyPass holds their details, KYC and bank accounts): `DELETE /auth/ceypass` always answers 409 `ceypass_required`. Support: `POST /auth/ceypass/admin-disconnect/:userId` (`x-admin-key`; 404 when none, 409 when it's their only sign-in) disconnects it and ends every session, next to the passkey `admin-reset` for a taken-over account. A connect returns to its `return_to` with `?ceypass=connected`, or `?ceypass_error=<code>` (`ceypass_in_use` when it's another member's, `ceypass_other_account` when they have a different one, `cancelled`, ...), never to the sign-in screen; only `signed_out` (no session) goes to `/?login_error=`. The app reads the connection from `GET /user/me` `ceypass_link_id`. Extra `login_error` codes: `missing_link_id`, `ceypass_in_use`, `ceypass_other_account`, `signed_out`, `passkey_required`, `ceypass_unavailable`. CeyPass sending the browser back with `error=access_denied` is `cancelled`; any other OAuth error (`invalid_scope`, `unauthorized_client`, `server_error`, ...) is our setup or CeyPass's, so it is `ceypass_unavailable` (as `login_error` or `ceypass_error`) and a `config` alert with the error and `error_description` (at most hourly)
   - **One person, one member (CeyPass link)**: a new member from Sign in with CeyPass gets `user.telegram_question = 'pending'`: `GET /user/me` returns `telegram_question` (`'pending'` | null; null once they have Telegram) and the app asks whether they also use Telegram; `POST /user/telegram-question { answer: 'yes' | 'no' }` clears it. **Mini App login finds them by link**: no member with this Telegram ID → CeyPass's `POST /v1/auth/telegram` (asked once per login; the launch check reuses the answer); signed in with every scope and the link is a member without Telegram → their Telegram ID (and Telegram username) is saved on that member (`attachTelegram`, "Telegram added to a web member"; they keep their v4 account ID) and the login is theirs; otherwise a Telegram member is created as before. **Another Telegram account of the same CeyPass account** (multi-wallet): the link's member already has Telegram → this Telegram account becomes another of their wallets (`member_wallet` row, label `@username`) and the login is theirs; next launches find them by that wallet (`walletHolder`). A Telegram member T for it that holds nothing (switchover's "empty") is retired into the link's member at the launch check (`attachTelegramWallet`, same transaction rules as the switchover); one holding data keeps `ceypass_in_use` `other_telegram`. **Wallet at Mini App login**: always `/init` with the initData (never the old join into an app wallet: wallets are kept apart; `joinTelegramWallet` is unused, `walletJoinError` is always null), then the session's wallet: the member's web wallet when `/init` names it by that web wallet's account ID (a Telegram account the bot joined to it before), else this Telegram account's row (added if missing). The session keeps it (`user_session.wallet_id`, fixed) and `last_used_at` is touched
   - **Switchover** (`ceypass-switchover.service.ts`): when a Telegram member T without CeyPass gets link L (Mini App launch check, or the connect callback, web or Mini App) and L is held by a member W without Telegram, instead of `ceypass_in_use` the one without data is folded into the other. "Empty" = no `subscription`, `transaction`, `buy_order`, `sell_order` or `user_bank_account` rows, KYC `NOT_STARTED`/null, and a bot balance of exactly 0 (unreadable = not empty). W empty (or both) → L moves to T, W is retired. T empty, W has data → T's `telegram_id` moves to W (T's cleared first: unique), T is retired, and the caller goes on as W: the Mini App login answers W's session (that Telegram wallet becomes one of W's); a web connect sets a web session cookie for W; a Mini App connect ends T's session, so the app re-exchanges its initData and lands on W. Both hold data → `ceypass_in_use` as before; never when W has Telegram. Balances are read with nothing held, then one short transaction locks both rows (id order, `lock_timeout` 5 s), re-checks nothing changed and that the one retired still holds no rows, and moves things. In that transaction the retired member's app `username` moves to the one kept when they have none (cleared on the retired row first: unique), else it's cleared so it's free again, and its `user_passkey` rows are deleted. **Retired** (`user.retired_at`, `retired_into`, migration `20261214000005`): every session revoked, `SessionService.validate`/`isLive` refuse them, `findTelegramMember`/`getUserByCeyPassLink` skip them and passkey login refuses them; the row stays. Admin: member counts and analytics (`summary` users, daily `newUsers`, the KYC breakdown) leave them out; admin member lists keep them with `retiredAt` / `retiredInto` (null for everyone else) next to `telegramId`. Web members who joined with CeyPass before `telegram_question` existed get `'pending'` from migration `20261214000006` (not retired, no Telegram, linked, not asked)
   - **CeyPass is required in the Mini App** whenever CeyPass is fully set up (`CEYPASS_CLIENT_ID` **and** `CEYPASS_API_KEY`, the same condition as `CeyPassApiService.isEnabled()`, so never while the login reports `ceypass: off`; no separate switch, by the owner's decision: it ships together with the app's gate screen; `ceypass-required.ts`): a `miniapp` session whose member has no `ceypass_link_id` gets 403 `{ code: 'ceypass_required', message }` from `ConditionalAuthGuard` on every route not marked `@AllowWithoutCeyPass()`: `GET /auth/me`, `POST /auth/logout`, `POST /auth/logout-all`, `POST /auth/ceypass/connect`, `GET /user/me`, and, so a member can still stop paying and see their money, the cancels `POST /subscription/cancel` and `POST /sell/orders/:id/cancel` and the reads `GET /p2p/me` (balance), `GET /transaction/list`, `/latest`, `/bot-history`, `/dca-summary`, `GET /subscription/current`, `GET /sell/orders`, `GET /sell/orders/:id`, `GET /buy/orders/:orderId`. Nothing else that moves money or changes data (`GET /auth/ceypass`, `miniapp-start` and the callback are public). Web sessions and legacy JWTs aren't gated; KYC initiate's 409 `ceypass_required` is unchanged. Mini App login always answers a session token, whatever `ceypass` says
   - **CeyPass account events** (`ceypass-account.service.ts`, `ceypass-state.ts`, migration `20261215000001`): `user.ceypass_state` (null = fine; native enum `enum_user_ceypass_state`: `needs_reconnect` | `on_hold`) is what CeyPass last said about the member's linked account. CeyPass sends `consent.revoked` (they stopped sharing with us), `user.deleted`, `user.suspended` and `user.restored` to every product with a webhook set up (no subscribing; payload `{ id, type, link_id, created_at }`). Each only says something changed: we read `GET /v1/user/status?link_id=` (`{ active, reason: suspended | deleted | revoked | null }`) and save what it says now (active → null, suspended → `on_hold`, revoked/deleted → `needs_reconnect`), so repeats and out-of-order events land on the same answer; only while the link is still theirs. CeyPass not answering → 503 (it sends the event again); a status 404 (a link CeyPass doesn't know for us, e.g. the wrong key) changes nothing. **Self-heal**: any link call (`GET /v1/user`, `/v1/kyc`, KYC/bank sessions, bank list, payout detail) answering 404 `link_not_found` (revoked or deleted) or 403 `user_suspended` checks the status the same way (`CeyPassApiService.onLinkError`); a transient error never changes it. **needs_reconnect**: the link stays (CeyPass gives the same link back when they connect the same account again; clearing it would turn a web member's next CeyPass sign-in into a new member), but it's dead: `ceypassLinked` is false (the Mini App gate: 403 `ceypass_required`), KYC/contact/bank reads treat them as not linked (`liveCeyPassLink`), the Mini App login answers `ceypass: { status: 'connect_required', reconnect: true }` ("Connect CeyPass again") unless CeyPass knows this Telegram account again. Connecting again (`connectCeyPass`: Mini App launch, Mini App or web connect; the switchover treats a dead link like none) replaces the link and clears it, but a different CeyPass account only when the old one is gone: `reconnectRule` reads the old link's status, and only `deleted` (or a link CeyPass doesn't know) allows any account; otherwise it's `ceypass_reconnect_same_account` (web connect error, Mini App conflict code) and nothing changes. CeyPass reports an account deleted after the member stopped sharing as `revoked`, so that member needs support. The same account gets the same link id back, so reconnecting it always works; a CeyPass sign-in with the same link clears it too. The web app reads it from `GET /user/me` `ceypass_state` (Settings shows Connect). **on_hold**: any session (Mini App or web, and a legacy 7-day JWT: `SessionService.legacyMember`) gets 403 `{ code: 'account_on_hold' }` on every route not marked `@AllowWithoutCeyPass()` (same few routes as the gate: who am I, log out, cancels, balance/history reads); the Mini App login answers `ceypass: { status: 'on_hold' }` after asking CeyPass's status again (a missed `user.restored` lifts it there). Only CeyPass's status ends `on_hold`. PayHere plans keep charging (PayHere bills the card on its own schedule; we have no charge job) and their payments are recorded as usual, but **buy settlement waits**: `retryUnsettledTransactions` leaves out (and its claim re-checks) SUCCESS payments of a member `on_hold`, without using an attempt or a backoff, so they stay unsettled and settle on the first run after the hold is lifted. Nothing expires or fails unsettled payments meanwhile (they count as owed in liquidity and analytics). Sell payouts are unchanged. The admin member and bank review lists don't ask CeyPass about a member with a `ceypass_state` (CeyPass answers 404 / 403): `kycStatus` null, `liveUnavailable` false, `ceypassState` says why
   - **Mini App login**: `POST /auth/telegram/miniapp { initData, referral_code? }` at launch → `{ token, expiresAt, absoluteExpiresAt, user, isRegistered, walletLinked, canMessage, walletJoinError, ceypass }`; the app keeps the token in memory/sessionStorage and sends it as Bearer. On a 401 it re-exchanges (or asks the user to reopen the app)
   - **CeyPass at Mini App launch** (`ceypass-miniapp.service.ts`, `ceypass-api.service.ts`; on when `CEYPASS_CLIENT_ID` and `CEYPASS_API_KEY` are set): a member not linked yet has the verified initData passed to CeyPass's `POST /v1/auth/telegram` (signed like CeyPay: `x-api-key` = key id, `x-timestamp`, `x-signature` `v2=` HMAC-SHA256 of `v2\n<ts>\nPOST\n<path>\n<body>` keyed with SHA256(secret); 4 s timeout). When CeyPass knows their Telegram account and they allowed every `CEYPASS_SCOPE` scope, its `link_id` is saved (`connectCeyPass`) with no screen, and the member gets the same "CeyPass was connected" DM as a connect. It runs alongside the bot's `/init`, so a slow launch waits for the slower of the two (3 s / 4 s). `ceypass` in the login answer: `off`, `connected` (linked; CeyPass isn't called again), `connect_required` (unknown to CeyPass, or not allowed yet: the app shows Connect CeyPass; `reconnect: true` when their link died), `on_hold` (CeyPass suspended their account), `conflict` + `code` (`ceypass_in_use` / `ceypass_other_account`), `unavailable` (no answer; the login goes on). We never ask for the email, code or consent ourselves: that happens on CeyPass's pages
   - **Connect CeyPass from the Mini App**: `POST /auth/ceypass/connect { return_to, init_data }` with a Mini App session (Bearer, no cookies). The token alone isn't enough (it lives 7 days in sessionStorage): `init_data` must be this launch's Telegram initData, valid, at most 15 min old and for the session's member, else 403 `miniapp_reopen_required` (the app asks them to reopen it). It answers a one-time link `BASE_URL/auth/ceypass/miniapp-start?ticket=` (Redis `dca:ceypass-ticket:<sha256>`, 2 min, taken once) that the app opens in its own webview; that page checks the session is still live, sets the attempt cookie (sealed with `link_session_id`) and redirects to CeyPass. The callback then checks that Mini App session is still live (`SessionService.isLive`) instead of a web session cookie, and needs no passkey unlock (Telegram's passcode is the Mini App's gate). Same `?ceypass=connected` / `?ceypass_error=` return as the web connect; an unknown or used ticket → `/?ceypass_error=attempt_expired`. A legacy JWT still gets 403 `web_session_required`. **Telegram link ticket**: with `CEYPASS_API_KEY` set, the connect first sends this launch's initData and the attempt's PKCE challenge to CeyPass's `POST /v1/auth/telegram/ticket` (2 s); on a 2xx the verifier rides in the Redis ticket and the authorize link gets `prompt=consent`, so CeyPass's consent screen offers "Link Telegram" (it links only at our code exchange). Any refusal (409 `identity_in_use`, ...) or no answer: the connect goes on as before. The web connect never asks
   - Verifiers, kept separate: `verifyTelegramMiniAppInitData` (HMAC-SHA256 with `HMAC("WebAppData", botToken)`, constant-time, `auth_date` ≤ 15 min, under the bot's 1 h) and `verifyTelegramOidcIdToken` (legacy `POST /auth/telegram-oidc` only; Telegram JWKS, RS256, `iss`, `aud` = client ID, `exp`; the numeric `id` claim is the user id - without it `missing_telegram_id`, never a fallback to `sub`). `user.telegram_sub` holds the web `sub` the removed web login recorded (nullable, unique; no longer written); accounts link on the Telegram ID (`user.telegram_id`, `UserService.findTelegramMember`; an old-shape row whose `id` is still the Telegram ID is found too). A login that finds no one creates the member with `user.id` = their account ID. Login answers keep `user.telegram_id` = the member id under its old name (what the app reads), and a legacy JWT carrying a Telegram ID is resolved to the member by `telegram_id` (`SessionService.memberIdForLegacyId`)
   - **Each login links the wallet**: right after verifying, the credential goes once to the bot's `/api/v1/init` (`P2pService.init`), then is dropped (never stored). A bot outage doesn't block login (`walletLinked: false`)
   - **`ConditionalAuthGuard`**: `Authorization: Bearer` first (a session token, or a legacy 7-day JWT until they expire); when present it decides alone (no fallback to the cookie). Otherwise the session cookie (`__Host-sid` in production, `sid` elsewhere: HttpOnly, Secure in production, SameSite=Lax, Path=/, no Domain); cookie-authenticated non-GET/HEAD/OPTIONS requests need an `Origin` from `APP_URL` (CSRF). `ENABLE_AUTH=false` (mock user) is refused in production by env validation
   - No proxy: the app calls this API directly with credentials; `APP_URL` origins get credentialed CORS (like `ADMIN_APP_URL`). Production shares a site (`app.`/`api.bitcoindeepa.com`), so the `SameSite=Lax` cookie is sent. Dev/staging on two sites (vercel.app + railway.app): `APP_COOKIE_SAME_SITE=none` makes it `SameSite=None; Secure` (refused in production; Safari and the iOS Telegram WebView block it, the Mini App's Bearer isn't affected). Sign in with CeyPass returns to `APP_URL` + `return_to`. `TRUST_PROXY` (hops or proxy IPs) makes `req.ip` the real client
   - `AuthRateLimiter` (Redis fixed window, fails open without Redis) on the login routes only - never `/auth/me` or logout: `start`/`callback` 20/min per IP (over the limit redirects to `?login_error=rate_limited`), `miniapp` 120/min per IP (mobile CGNAT) and 10/min per Telegram user (counted after initData is verified). `TRUST_PROXY` is required in production, or every client shares the proxy's IP
   - Login waits for the bot's `/init` at most 3 s (`LOGIN_INIT_TIMEOUT_MS`), then goes on with `walletLinked: false`. A web login revokes the browser's previous session cookie
   - Legacy `POST /auth/telegram` and `POST /auth/telegram-oidc` still mint 7-day JWTs until `LEGACY_JWT_ISSUE=false`, then answer 410. A legacy JWT is `sessionKind: 'legacy'`: it can read, but `SessionRequiredGuard` (on `/p2p/*` and `POST /sell/orders/:id/pay`) refuses it with 403 `relogin_required`, since it can't be revoked and never needed to spend before. Remove them, the legacy JWT path in the guard and `JWT_SECRET` 7 days after that flip
   - `@CurrentUser()` decorator for extracting user context
   - **Passkeys** (`src/modules/passkey/`, `@simplewebauthn/server`, table `user_passkey`: public key, counter, transports, name): optional WebAuthn lock for the **web/PWA** app. RP ID = `WEBAUTHN_RP_ID`, else `APP_URL`'s host (changing it orphans every passkey); origins = `APP_URL`'s. User verification required (Face ID / fingerprint / device PIN); attestation `none`. Each prompt's challenge lives on the session (`user_session.webauthn_challenge*`, 5 min) and is taken in one `UPDATE` (single use, even when the response then fails). A web session of a member with a passkey is locked until it unlocks (`user_session.unlocked_at`, valid `UNLOCK_TTL_MS` = 12 h); the first passkey locks the member's other sessions. `PasskeyUnlockedGuard` (after `ConditionalAuthGuard`) refuses `POST /bank-accounts` and `DELETE /bank-accounts/:id` with 403 `passkey_required` while locked; a legacy JWT gets 403 `relogin_required` there once a passkey exists. **Sends and sale payments need a passkey approval each, on the web (mandatory)**: `PasskeyApprovalGuard` + `@RequirePasskeyApproval('p2p_send' | 'sell_pay')` on `POST /p2p/send` and `POST /sell/orders/:id/pay`. The app gets options from `POST /passkey/approve/options` (the challenge is stored with the action's key, `approval-action.ts`: recipient + amount + idempotency key, or the order id) and sends the WebAuthn response base64url-JSON in `X-Passkey-Assertion`; the guard rebuilds the key from the real request, so an approval works for that one action, once. No passkey → 403 `passkey_setup_required`; missing/used/other action → 403 `passkey_approval_required`; bad signature → 400 `passkey_not_verified`. A good approval also unlocks the session. Only web sessions with `APP_URL` set; Mini App sessions skip it. Paying a sale from the bot chat is Telegram's, not ours. **The Mini App is never locked and can't manage passkeys** (403 `passkey_unavailable`): Telegram's webview can't run WebAuthn for our domain (iOS WKWebView only allows the host app's associated domains), so there Telegram's own app passcode is the gate. Adding a second passkey or removing one needs an unlocked web session. Reads are never gated. A failed passkey is never 401 (the app signs out on 401). **Asking on app open is the member's choice** (`user.passkey_lock_on_open`, default on, set on again whenever they add their first passkey): `GET /passkey` returns it as `lock_on_open` (false without a passkey) and the web app shows its lock screen on open only when it's true; `PATCH /passkey/settings { lock_on_open }` changes it for all their sessions (turning it off needs an unlocked session, turning it on doesn't). It only decides the prompt on open: sends and sale payments still need an approval each, and bank account changes and passkey management still need an unlocked session (the app unlocks on their 403 `passkey_required`). Lost phone: support checks who they are and calls `POST /passkey/admin-reset/:userId` (`x-admin-key`)
   - **Sign in with passkey (web)**: `POST /auth/passkey/options` → `{ attempt_id, options }` (no user yet: discoverable credentials, the browser lists them; challenge in `passkey_login_attempt`, 5 min) → `POST /auth/passkey/login { attempt_id, response }`: the attempt is deleted first (single use), the passkey found by `credential_id` (unique across members), its signature checked, then a `web` session cookie like Sign in with CeyPass (previous browser session revoked), **already unlocked**. Rate-limited `passkey` 30/min per IP. No Telegram credential, and none is needed: the bot names the member by `X-BDB-User` with no expiry. Expired attempts go with the daily session cleanup

2. **User Module** (`src/modules/user/`)
   - User profile management and creation
   - **Contact details** (`MemberContactService`, `src/modules/ceypass/member-contact.service.ts`): read live, never copied. Name and email from CeyPass `GET /v1/user` (`profile`, `contact`; email null until verified there), the address on their ID from `GET /v1/kyc` `address` (once VERIFIED), the phone from our `user.phone` (CeyPass doesn't verify phones). An address typed at checkout (`user.address` / `city`) is used only until CeyPass has one; the city is the typed one, else the ID address's last comma part; country defaults to Sri Lanka. PayHere checkouts (`POST /buy/payhere-link`, `POST /subscription/payhere-link`) use it: anything missing answers 409 `{ code: 'checkout_details_required', missing: ['email'|'phone'|'address'] }` before an order is stored, the app asks, saves with `PUT /user/checkout-details` and tries again. CeyPass failing is 503 `ceypass_unavailable` (403 = `ceypass_consent_required`), never a fallback to old copies; a member not linked while CeyPass is on is 409 `ceypass_required`. With CeyPass off, our own columns. `user.email` and the old profile columns are no longer written (kept, not dropped). The admin member list shows the same live details (`email`, `city`, `country`; `phone` ours), read per row: a member CeyPass can't be read for gets those and `kycStatus` null with `liveUnavailable: true` (one warning per page), never a failed page; its `q` search still matches the stored `email`/`phone` columns
   - **One member = one ID** (`member-id.ts`): `user.id` is the member's account ID for everyone (uuidv5 of the Telegram ID for Telegram members, a random v4 for members who joined without Telegram). Telegram members who joined before this still have their Telegram ID as `user.id` until `bun run rekey:members` moves them (run only after the bot's dev → main release: older bots read only Telegram IDs; every FK to `user.id` is `ON UPDATE CASCADE`, migration `20261214000004`), so code works with both shapes: find Telegram members by `telegram_id` (`findTelegramMember`), never by `user.id`; read a member's Telegram ID with `telegramIdOfMember(row)` (the column, or an old-shape id); `isAppAccountId` (v4) = an app wallet, never a Telegram member's. The Telegram ID is only a delivery address (DMs, `/init`, initData checks). Outside records keyed by the old id keep it (`stableMemberRef`: the passkey user handle, CeyPay's `externalUserId`)
   - **Multi-wallet** (`member-wallet/`, migration `20261217000001`): one member (one CeyPass account) owns several wallets: one per Telegram account, and an optional web wallet. KYC, bank accounts and limits stay the member's. **Which wallet a request works with** is resolved only on routes that use one, by `WalletGuard` (after `ConditionalAuthGuard`, before `PasskeyApprovalGuard`) → `MemberWalletService.forRequest` → `user.wallet` (+ `walletResolved`): on the web each browser tab names its own in the **`X-Wallet-Id`** header (one of the member's open wallets, any letter case; another member's, a closed, unknown or malformed id → 404 `wallet_not_found`); no header → the member's first open wallet (oldest), else **none** = `null`; nothing about the pick is stored (the cors package reflects requested headers, so the preflight allows it). Mini App / legacy JWT: fixed, the session's `wallet_id` (the Telegram account it was opened from) when still open, else the primary wallet; a header naming another wallet → 400 `web_only`. `undefined` (mock user, unknown member) = `user.id` as before. `requestWallet(user)` throws (500) on a route without `WalletGuard`, so a forgotten guard can't silently fall back to the primary wallet; routes with it: `/wallets`, `/user/me` (and the `/user` routes answering it: telegram-question, avatar, username), `/p2p/me`, `/p2p/send`, `/p2p/transfers/:id`, `/buy/payhere-link`, `/subscription/payhere-link`, `/sell/quote`, `/transaction/list|latest|bot-history|dca-summary`, `/passkey/approve/options`. Prices, KYC, bank, passkey settings etc. never read `member_wallet`. `requireWallet(user)` throws 409 `wallet_required` for none: P2P, buy and plan checkouts, sell quote; `dca-summary` (per wallet: its bot balance, and purchases with that `wallet_id`, null ones counting for the primary; cached per member + wallet) and `bot-history` read the request's wallet and show empty for none. New buys, plans and sales record the request's wallet (plans can't move). Sale pay-in-app approves from the order's wallet. Endpoints: `GET /wallets` (`{ wallets: [{ id, kind, label, selected, primary }], selected_wallet_id }`; `selected` = this request's wallet), `POST /wallets/web` (web only, 400 `web_only` elsewhere; makes the bot's app wallet with `POST /api/v1/wallet`, named by the member's own v4 id, or `webAccountIdFor(user.id)` (sha256-derived, v4 bits) for a Telegram member, so repeats name the same wallet; adds the row and answers the list with it selected; 503 `wallet_unavailable` when the bot won't). `GET /user/me` has `wallet_status` (`none` | `ready`) and `wallet` (`{ id, kind, label }` | null). `primaryWalletOf` never creates a web row any more (only `POST /wallets/web` does); a Telegram row is still added when missing. A send's passkey approval is bound to the request's wallet (`approvalKey` `p2p_send@<wallet id>:...`), so an approval made in a tab on wallet A can't send from B; `POST /passkey/approve/options` answers `wallet` (`{ id, kind, label }` | null: the send's wallet, or a sale's own) for the approval sheet. `/transaction/list` and `/transaction/latest` show the request's wallet only (records without a wallet count for the primary; none = empty / 404; cached per wallet); `/sell/orders` lists every wallet's sales with `walletId`. **Known limit:** the bot's P2P daily limit (500k) counts per wallet (per `X-BDB-User`), so a member with N wallets can send N × the limit a day; our buy and sell limits stay per member. A real fix needs the bot to know members (separate bot change). Folding an empty member into another (`retireInto`) is allowed even when its dead (`needs_reconnect`) link was another CeyPass account's: it holds nothing (checked again under the lock); only a live link stops it.
   - **Member wallets** (`member-wallet/`, migration `20261216000001`; the groundwork): `member_wallet` lists the bot wallets a member owns: kind (native enum `enum_member_wallet_kind`) `telegram` (`telegram_id`, unique among open wallets) or `web` (an app wallet, `app_account_id` = its v4 account ID, unique); `closed_at` = no longer used (a member retired by the switchover). Today every member has one: the wallet named by their `user.id` (an app member who added Telegram keeps their `web` one: the bot joins the two). `subscription`, `buy_order`, `transaction` and `sell_order` carry `wallet_id` (nullable: the previous release inserts rows without it; null = the member's own wallet, as before): a new checkout gets the member's primary wallet (`MemberWalletService.primaryWalletIdFor`, which adds the row if missing), its plan and payments copy it, a sale quote gets it. Settlement (`retryUnsettledTransactions`) and sell collect/refund name the bot user through the record's wallet (`botUserOf`: a member's own Telegram wallet by `user.id`, so requests are unchanged; another Telegram account's by its account ID; an app wallet by its account ID), only ever a wallet of the record's own member (else the member's own id). Kept in step: Telegram login (`upsertTelegramUser`), CeyPass sign-up (`createCeyPassMember`), the switchover (closes the retired member's wallets); a re-key moves `user_id` (FK `ON UPDATE CASCADE`). Not readable by the analytics role.
   - **Deploy order**: the bot's dev → main release (account IDs in `X-BDB-User`, in `/send` `to`, the collect payer, `/userbalance`, `/usertransactions`) must be live **before or together with** this release, not only before `rekey:members`: from this release on every new Telegram member is created with `user.id` = their v5 account ID, and an older bot can't serve them (balance, sends, sales, collect all fail). **Rollback**: rolling back below this release breaks login for every member created by it (the old `upsertTelegramUser` inserts `id` = Telegram ID and hits the v5 row's unique `account_id` / `telegram_id`), and, after `rekey:members --execute`, for every re-keyed member too. Roll back to this release or later only

3. **Package Module** (`src/modules/package/`)
   - DCA subscription package management
   - Predefined weekly/monthly plans with different investment amounts

4. **Subscription Module** (`src/modules/subscription/`)
   - User subscription lifecycle management
   - PayHere payment link generation
   - Subscription cancellation via PayHere API: PayHere first, then `is_active = false` here, with no DB transaction held across the call; if our update fails after PayHere cancelled, a `stopped` alert asks a human to mark it inactive
- Never hold a DB transaction or row lock across an external HTTP call (PayHere, CeyPay, Didit, the bot): claim the row in a short transaction, call with nothing held, record the result with a conditional update (#97)

5. **Transaction Module** (`src/modules/transaction/`)
   - PayHere webhook processing and signature validation
   - Transaction status tracking and history
   - MD5-based webhook verification

6. **PayHere Module** (`src/modules/payhere/`)
   - Payment gateway integration service
   - OAuth token management for API access
   - Payment link generation with proper signatures

7. **Knex Module** (`src/modules/knex/`)
   - Database connection management with connection pooling
   - Environment-specific configurations
   - Connection monitoring and keep-alive mechanisms

8. **Bitcoin Price Module** (`src/modules/bitcoin-price/`)
   - One price everywhere: `getBtcLkrRate()` = Ceylon Cash BTC/USD (`fx.ceyloncash.com/currency/BTC` `usd_price`) × CeyPay's USDT/LKR (`getQuote('1')`), rounded down to cents. Redis cache: BTC/USD 30s, USDT/LKR 5 min (each CeyPay fetch is a quote row in its `aggregator_fx_quote`, and the rate only moves every ~10 min). Fetches time out after 3s and a failure is remembered for 10s, so an outage costs one slow call per window. Returns null (never throws) when either is down; quote/price endpoints answer 503, and a payment is priced from the rate log below or, without a recent logged rate, left for the backfill cron
   - Automatic satoshi calculation for buys and DCA payments (`calculateSatoshis`, LKR only)
   - **Rate log** (`exchange_rate_log`): a 1-min cron (`recordExchangeRate`, one instance per minute via a Redis claim) appends the live rate as the single `is_active` row and deactivates the previous one; nothing is written while the price is down, and it doesn't run (no rate API calls) when `ENABLE_BITCOIN_TRACKING=false`. `calculateSatoshis` falls back to the active row when the live price is unavailable and the row is at most `EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS` old (default 180, max 900, 0 = off; empty or invalid = the default), so a payment made during a short outage is priced at once instead of waiting for the backfill cron. Set `is_active = false` by hand to take a bad rate out of use. Quotes, sell and displayed prices (`getBtcLkrRate`) never use it
   - Which price a payment got: `calculateSatoshis` returns `source` (`live` | `log`) and `priced_at`. `transaction.coingecko_timestamp` stores `priced_at` - the time of the payment for a live price, the logged row's `created_at` for a logged one - and the "Bitcoin buy calculation for <payment id>" log line names the `exchange_rate_log` row (warn level when it was the log)
   - CoinMarketCap (`COINMARKETCAP_API_KEY`) is display only: the wallet's `24_hr_change` (`getBitcoin24HrChange()`, cached `BTC_PRICE_CACHE_TTL`, 0 when unavailable). Never use it for a price

9. **Didit KYC Module** (`src/modules/didit/`)
   - **KYC through CeyPass, read live** (`src/modules/ceypass/`, on with `CEYPASS_CLIENT_ID` + `CEYPASS_API_KEY`; everything below about Didit applies only while it is off): CeyPass runs the verification and is the only answer. `POST /user/kyc/initiate` needs `user.ceypass_link_id` (409 `ceypass_required`; 409 `ceypass_consent_required` when they linked before KYC was asked for) and answers CeyPass's session `{ session_id, url }` (`POST /v1/kyc/session`; the URL is never stored or logged). Body `{ returnTo? }`: a same-app path (`safeReturnTo`; left out or not one → `/verification`); `callback_url` = `APP_URL` + it + `?kyc=done` (on BitcoinDeepa's CeyPass product domain), so Didit sends the member back there when they finish instead of leaving them on its "close this page" (no `APP_URL`: no callback, one warning). **Every gate reads it live** with `CeyPassKycService.kycFor(member)` (`GET /v1/kyc`, cached 10 s in Redis `dca:ceypass-kyc:<link id>`: status, verified time and ID name only, never the address or document; CeyPass's `kyc.updated` webhook only deletes that key): `UserService.getKycStatus` (so `KycVerifiedGuard`, buy, plans, sell, bank routes), `GET /user/kyc/status`, the `kyc_*` fields of `GET /user/me` (null there when CeyPass can't be read, so the profile still loads), the bank name check (`verifiedNameFor`), the bank approve re-checks (read before the transaction, never across a lock), CeyPay's originator record, and the admin member and bank review lists. Status map: VERIFIED→APPROVED, PENDING→IN_PROGRESS, IN_REVIEW, FAILED→DECLINED, NOT_STARTED (unknown = NOT_STARTED with a warning). Not linked, or linked without the KYC scopes (403), = NOT_STARTED: **a Didit approval no longer counts**. CeyPass not answering is 503 `ceypass_unavailable`, never a fallback to the stored columns. Nothing writes `user.kyc_*` from CeyPass any more (the columns stay; Didit webhooks for old sessions still write them, but nothing reads them while CeyPass is on; `kyc_provider` is no longer set to `ceypass`). **Didit's start is off**: with CeyPass off `POST /user/kyc/initiate` answers 410 `kyc_moved_to_ceypass` and `GET /user/kyc/status` gives the stored status with `url: null`. Still reading stored columns (not gates): admin analytics KYC counts, the admin members `kyc` filter, the switchover's "empty" check, the P2P recipient name. CeyPay's originator record is built from CeyPass's `kyc.profile` + `kyc.document` + `kyc.address` (`originatorFromCeyPass`: ISO alpha-3 `nationality_code` → alpha-2 (null when CeyPass didn't read the nationality: refused as missing), the ID's address (top-level `address`, its own scope) else the profile's, `cddReference` = `ceypass:<link id>`); the ID number is read for that call only, never stored. Default `CEYPASS_SCOPE` is `openid profile contact kyc.status kyc.profile kyc.address kyc.document bank.read bank.payout` (BitcoinDeepa's CeyPass product must be allowed `kyc.address` and `profile`; `profile` gives the name they asked to be called (`name`): a new CeyPass member is created with it, and a member still on the default name `Bitcoin Deepa member` gets it at their next CeyPass sign-in or connect (`adoptCeyPassName`; a name they already have, e.g. Telegram's, is never replaced); the Mini App launch check wants all of them, so a member who allowed less is sent to CeyPass's consent page)
   - KYC (Know Your Customer) verification integration via Didit API
   - Verification session management and webhook handling
   - ID verification, liveness detection, face matching, and AML screening
   - Automatic user KYC status updates via webhooks: `X-Signature` (HMAC of raw body), `X-Timestamp` must be within 5 minutes; `DIDIT_WEBHOOK_SECRET` required in production
   - Sessions API v3 (`/v3/session/`); late `Not Started`/`In Progress` webhooks never overwrite a final KYC result; `Resubmitted` → `IN_PROGRESS`
   - A `Declined` result posts a Telegram alert (`logAlert('KYC', ...)`) with the reason, each check's warnings from the webhook `decision` (`kyc-issues.util.ts`) and the Didit session id; once per decline (not when the user was already `DECLINED`), best effort (never fails the webhook)
   - An `In Review` result posts a card to the Lark KYC group (`src/modules/lark/`, custom bot webhook `LARK_KYC_WEBHOOK_URL`, signed with `LARK_KYC_WEBHOOK_SECRET` when set; same card as CeyPay's): name from the ID, user id, usernames, email and an "Open in Didit" button (`DIDIT_CONSOLE_PATH`, else the session id). Once per move into review (not when the user was already `IN_REVIEW`), best effort (5 s timeout, never fails the webhook); unset URL = skipped
   - Uses strongly typed KYC status enum for database consistency

10. **Admin Module** (`src/modules/admin/`) - everything behind the admin dashboard. `AdminModule` bundles one Nest module per area: `auth/`, `analytics/`, `transactions/`, `members/`. List endpoints share `common/pagination.ts` (`PaginationQueryDto`, `@SearchQuery()`, `toPage`, `likeEscape`). Add new admin areas as sibling folders and import them in `admin.module.ts`
   - **auth/**: Better Auth (email + password) for the admin dashboard (BitcoinDeepa-Admin-FE), mounted on Express at `/api/admin-auth/*` in `app.setup.ts` (before Nest's body parsers)
   - Tables `admin_user`, `admin_session`, `admin_account`, `admin_verification` (snake_case; mapping in `admin-auth.config.ts`). Separate from the Telegram `user` table; the analytics role has no access
   - Only `role = 'admin'` users can get a session (`databaseHooks.session.create.before`); public sign-up is disabled
   - Create the first admin with `bun run admin:create --email <email> --name "<name>"` (prod build: `node dist/src/scripts/create-admin.js ...`; password prompted or `ADMIN_PASSWORD`)
   - **iam/** (RBAC): each admin has one `admin_user.role_id` (`admin_role`); a role grants read and/or write per feature (`admin_role_permission`, features in `iam.constants.ts`, write implies read). Super Admin (fixed id `SUPER_ADMIN_ROLE_ID`) can do everything and can't be edited; system roles can't be renamed or deleted. `AdminSessionGuard` loads the role (`loadAdminAccess`) and checks the route's `@AdminFeature(feature)` (read for GET/HEAD, write otherwise) or `@AdminPermission(feature, level)`; `@AdminPublic()` needs only a session; a route that declares nothing is refused. `/admin/iam/users`, `/admin/iam/invites` and `/admin/iam/roles` (feature `iam`): change role, deactivate (bans + deletes sessions), invites, role CRUD. **`iam` write is not Super Admin**: only a Super Admin can give or take away the Super Admin role, invite a Super Admin (or resend/revoke such an invite) or change/deactivate a Super Admin, and anyone else can only give, invite to, edit or act on roles that grant no more than their own (`canManageGrant`) and can't edit their own role. Nobody changes their own role or deactivates themselves; the last active Super Admin is kept. Better Auth's own admin-plugin HTTP routes are off
   - **Invites and password reset** (`admin-invites.service.ts`, `src/modules/email/`): new admins join only by email invite (`admin_invite`: SHA-256 of the token, 7 days, single use, one open invite per email); accepting creates the account with the invite's role. Password reset is Better Auth's (`/request-password-reset`, `/reset-password`, signs out everywhere). Email goes through Resend (`RESEND_API_KEY`, `EMAIL_FROM`); unset, nothing is sent and the invite API returns the link. Never log or send a live token: the email text is printed only with `NODE_ENV=development` at `debug` (console only; log/warn/error reach the `log` table, readable through the DB MCP), and Resend idempotency keys use the token's hash
   - Protect admin endpoints with `@UseGuards(AdminSessionGuard)` plus `@AdminFeature(...)`, and read the session with `@CurrentAdmin()` and the role with `@CurrentAdminAccess()`
   - better-auth is ESM-only: it's loaded with a real dynamic `import()` (same trick as jose), so never import it statically outside `import type`
   - CORS: origins in `ADMIN_APP_URL` get an exact-match credentialed response; other origins keep `CORS_ORIGIN`, without credentials. Cookies are `SameSite=Lax` (`Secure` in production), so **sign-in only works when the dashboard and the API share a registrable domain** (`admin.<domain>` / `api.<domain>`). A dashboard on another site (a `vercel.app` preview against a `railway.app` API; `*.up.railway.app` and `*.vercel.app` are public suffixes, so even two Railway subdomains are different sites) signs in and then gets 401s. For dev/staging only, `ADMIN_COOKIE_SAME_SITE=none` makes it `SameSite=None; Secure` (HTTPS required; refused in production; Safari still blocks it). Admin requests other than GET/HEAD/OPTIONS must carry an `Origin` from `ADMIN_APP_URL` (CSRF)
   - **bank-reviews/**: admin review of users' payout bank accounts (uses `BankAccountService`)
   - **sells/**: `GET /admin/sells` (feature `transaction`), every sell order for the Sells page (read-only; the payout account shows only the bank name and last 4 digits)
   - **audit-log/**: `GET /admin/audit-log` reads the audit trail (see Audit Module)
   - **liquidity/**: `GET /admin/liquidity` - Bitcoin Deepa's own bot wallets (never members'): the DCA hot wallet and the Ceylon Cash multisig, read with `getUserBalance` by `BITCOINDEEPA_TG_ID_DCA` / `BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG` (optional; unset = `configured: false`). `dca` is the top-up plan (`liquidity-plan.ts`): owed = priced SUCCESS payments not settled, held or refunded, minus stopped settlements (attempts used up, no bot approval pending), which come back as `stoppedSats`/`stoppedCount` with `unpricedCount` beside them; outflow = settled payout sats of payments made in the last 14 days (by payment date: there is no settled-at); `low` below owed + 3 days of outflow, `critical` below owed; the suggested top-up fills it to owed + 14 days, rounded up to 10k sats. Feature `dashboard` (RBAC). Polled, so `@SkipAudit()`
   - **settlement-reviews/**: the review page - the review reminder's queues (`settlement/review-queues.ts`, shared so the two agree) without its age window, and the fixes the `x-admin-key` endpoints offer, behind the admin session and audited: retry a stopped settlement (`TransactionService.retryStoppedSettlement`: only rows in the stopped queue, never a held, retrying or awaiting-approval one), release a hold, mark a held buy refunded in PayHere (`markHeldBuyRefunded`), cancel a switched/duplicate plan at PayHere or record a manual cancel

16. **Audit Module** (`src/modules/audit/`, global) - the audit trail, `audit_log`: who did what as an admin, like CeyPay's (request level; no before/after row snapshots yet)
   - **Dashboard requests:** `AdminAuditInterceptor` (global) writes an entry for every request that got past `AdminSessionGuard` (`request.admin`), reads and writes, succeeded or refused: method, path, route, params, query, body (writes only), status, duration, error message (HttpException text only). Defaults: GET `READ` / POST `CREATE` / PUT, PATCH `UPDATE` / DELETE `DELETE`, entity `admin_request`. Name what an endpoint acts on with `@Audited({ action?, entity, idFrom? })` (`idFrom`: route param, default `id`, or `'response'` for a created row's `id`); leave a polled harmless endpoint out with `@SkipAudit()` (the `pending-count` endpoints and `GET /admin/me`). Requests a guard refuses (401, `SellEnabledGuard`'s 503) never reach an interceptor, so aren't entries
   - **Sign-in:** Better Auth `hooks` in `admin-auth.config.ts` (`authAuditEntry`, `admin-auth-audit.ts`): every `/sign-in/email` (refused ones too, with the email tried as `actor_email`, and the OAuth client when signing in to connect one), `/sign-out` and `/oauth2/consent` (an admin allowing or denying an MCP client: `CONSENT`, entity `oauth_consent`, id = client id)
   - **DB MCP:** every tool call, source `MCP`, entity `mcp_request` (see MCP Module)
   - Secrets never stored: fields named like `password`, `token`, `secret`, `cookie`, `authorization`, `oauth_query`, ... are `[REDACTED]` at any depth (`redactSecrets`); long values are cut. Never results or response bodies
   - New admin endpoint: nothing to do (it is audited); add `@Audited` when it acts on one row. Writes are fire-and-forget (`AuditService.log`): a failed insert is logged, never fails the request

11. **Bank Account Module** (`src/modules/bank-account/`) - users' payout bank accounts and their admin verification
   - User uploads a statement to R2 via a temporary presigned PUT (`POST /bank-accounts/statement-upload`), then submits the account (`POST /bank-accounts`). The backend `HEAD`s the object (exists, under the user's prefix, PDF/JPEG/PNG, <= 8 MB)
   - Every account starts `PENDING_REVIEW` (one in review/verified per user). `name_match_score` (ported CeyFi `name-match.util.ts`, account name vs **`user.kyc_full_name`**, the name Didit read from the ID) is only a reviewer hint. Never compare against `first_name`/`last_name`: those are the Telegram profile name, which the member controls. If `kyc_full_name` is missing it is fetched from Didit; without it submission is refused (503)
   - Admin approve re-checks KYC is still `APPROVED` (409 otherwise), registers it with CeyPay (aggregator user + bank account), then sets `VERIFIED`; CeyPay failure leaves it pending (502). Claim / call / record, never a lock across CeyPay: a short transaction claims the account (`approving_at`, 409 to a second approve, to a reject and to the member's remove while it holds; a claim older than `approvalClaimSeconds()` = max(120, 3 × `CEYPAY_TIMEOUT` + 30 s) is from a crashed approve and can be taken over, and reject/remove clear it), CeyPay is called with nothing held (an account CeyPay already lists for the member with the same bank, number **and name** is reused, since `addBankAccount` doesn't dedupe; the same number under another name, e.g. a rejected name resubmitted corrected, is added anew so payouts use the approved name), then a short transaction re-checks KYC and sets `VERIFIED` only if the claim still holds. The member's `user` row is never locked for the call (a lock there blocks every insert referencing them). Reject needs a reason; the same account can be resubmitted. The user gets a Telegram DM either way
   - **Through CeyPass: a payout picker** (CeyPass on and the member linked): their accounts live on CeyPass. They add one on CeyPass's own page (`POST /bank-accounts/ceypass-session { returnTo }` → `{ url }`, one-time, 15 min; `POST /v1/bank-account/session`, `return_url` = `APP_URL` + a safe path, so `APP_URL` must be on BitcoinDeepa's CeyPass product domain; CeyPass adds `?bank=submitted|cancelled`), where the statement goes and CeyPass reviews it. Statement upload and `POST /bank-accounts` answer 409 `ceypass_bank_required` for them. `GET /bank-accounts` is then the picker, read live from `GET /v1/bank-account/list` (their verified accounts + ones submitted through us in any status) on every call, same item shape plus `ceypassId` (also the `id`), `isDefault`, `chosen` (payouts go there; listed first), `selectable` (VERIFIED only; in review/rejected are shown, not choosable) and `fellBack`. `POST /bank-accounts/ceypass/:ceypassId` (KYC, passkey-unlocked) chooses one (409 `bank_account_not_verified`, 422 `holder_name_mismatch` when the holder isn't the person on their verified ID). **We keep only a pointer**: one `user_bank_account` row per account ever chosen, with `ceypass_bank_account_id`, `ceypay_user_bank_id`, bank code/name and the last 4 digits in `account_number` (`account_name` empty, no statement, no full number); `status` VERIFIED, `reviewed_by = 'ceypass'`, and `is_active` only on the chosen one. The first choice of an account registers it with CeyPay (CeyPay pays only to a registered `userBankId`): `payout-detail` (`bank.payout`) is read for that call only, never stored, and used only when its bank code and last 4 digits are the listed account's (else 409 + `stopped` alert); then `ceyPayBankFor` (shared with the admin approve: originator post, reuse a CeyPay account with the same bank, number and name, else add). Choosing an account chosen before reuses its row (no second registration). Switching is refused (409) while a sale to the current one is in flight; one change at a time per member (Redis `dca:bank-choose:<id>`, 60 s). Nothing chosen yet (and KYC approved) → CeyPass's default (else the first verified) is chosen at the next read. The chosen one gone from CeyPass or no longer verified (at the next list, the `bank_account.updated` webhook, or before a sale via `BankVerifiedGuard`, at most every 10 s, Redis `dca:ceypass-bank-sync:<id>`) → payouts move to the default, the member gets a DM and that list's item `fellBack: true`; none left → nothing chosen and selling answers "Add a bank account". Sell orders point at the row (FK) and the payout uses its `ceypay_user_bank_id` as before. `getVerifiedAccount` for a linked member only returns a CeyPass-backed row: older accounts reviewed here stay in the table but are never listed or paid to; the first CeyPass account chosen turns them inactive (one current account per member, `uq_user_bank_account_current`; refused (409) while a sale to one is in flight). `DELETE /bank-accounts/:id` on a CeyPass row is 409 `ceypass_bank_managed`. The admin review queue lists no CeyPass rows in any status, and no inactive ones (REJECTED excepted); a pending account the picker turned inactive leaves the queue, and approve/reject on any inactive row is 409 `bank_account_inactive`. A 403 from CeyPass's bank API (linked before the bank scopes) is 409 `ceypass_consent_required`; a list answer without a `bank_accounts` list is 503, never "no accounts". Scopes `bank.read bank.payout` (in the default `CEYPASS_SCOPE`)
   - `BankVerifiedGuard` (exported) gates anything that pays out to the account. Removing an account is blocked while a sell order on it is in flight

12. **Sell Module** (`src/modules/sell/`) - users sell sats for LKR paid to their verified bank account by CeyPay
   - **Switch:** off unless `SELL_ENABLED=true` (`SellEnabledGuard`, `src/common/sell-enabled.ts`): price, quote, confirm, bank list/upload/submit and admin approve answer 503; order views, the webhook and the crons keep working so in-flight sales finish. CeyPay + R2 env are only required in production when it is on
   - **Limits:** `SELL_MIN_SATS` (1,000), `SELL_MAX_SATS` per sale (5,000,000), `SELL_DAILY_MAX_SATS` per member over a rolling 24h (20,000,000; counts `COUNTED_SELL_STATUSES`). Checked at quote and again at confirm under a lock on the member's `user` row
   - **No collect mock:** a sale only pays out once the bot's collect request is `approved` and `paid` (staging uses the staging bot). `BITCOINDEEPA_COLLECT_MOCK` was removed; if still set it only logs a warning
   - **Balance:** the quote checks the bot's spendable balance (`spendableSats`: `available_balance`, wallet minus savings pots), not the whole wallet. If only the pots would cover it the 400 says so (withdraw from the pot in the bot first)
   - **Who can sell:** KYC `APPROVED` (`KycVerifiedGuard`) **and** a verified bank account (`BankVerifiedGuard` from bank-account). Both are re-checked at confirm, and the account again at payout time
   - **Pricing:** BTC/LKR from `BitcoinPriceService.getBtcLkrRate()` (see Bitcoin Price Module), so our LKR matches what CeyPay pays for the same USDT. Both rates are stored on the order. The whole sale is priced in LKR (`gross_lkr`, rounded down), then the fee `BITCOINDEEPA_SELL_FEE_BASIS_POINTS` comes off it in LKR (`fee_lkr`, rounded up), then the flat bank charge `SELL_BANK_CHARGE_LKR` (`bank_charge_lkr`, default 30; empty also means 30, set `0` for none); `amount_lkr` = gross − fee − bank charge is what the user gets. All sats collected stay with us. Quotes live `SELL_QUOTE_TTL_SECONDS`
   - **Confirm:** commits `QUOTED` → `COLLECTING` first with the approval deadline `collect_expires_at` (`SELL_COLLECT_WINDOW_SECONDS`, default 300, max 900), then, with no lock held, asks the user to pay via the bot's collect API (bot `dev` `docs/collect-api.md`; `BitcoinDeepaService.createCollect`, signed with the send key, `external_id` = order id so asking again returns the same request). The wallet needs `can_collect: true` on the bot; a refusal for our setup (`collect_not_allowed`, `collector_not_allowed`, auth) alerts and answers 503. **Nothing moves until the user approves**: Pay in the bot chat, or in the app via `POST /sell/orders/:id/pay` (P2P relay `/p2p/collect/{id}/approve` as the session user; needs P2P on). `SellService.syncCollect` follows the request (10s cron `syncCollects` with `waitForCompletion`, and `GET /sell/orders/:id` while `COLLECTING`, at most once per 3s per order via Redis): no request yet (confirm got no answer) → create again; `pending` past the deadline → cancel (a 409 `request_closed` means the user answered first: follow that); approved + `paid` → `SATS_COLLECTED` → payout (only if the request's `amount` and `external_id` match the order, else `NEEDS_REVIEW`); transfer `failed`/`cancelled`/`expired`, `declined`, request `cancelled`/`expired` → `EXPIRED` (nothing moved). `bot_collect_id` and `collect_state` (pending, awaiting_confirmation, processing, ...) are stored; the order view's `collect` shows them with `payInApp`. A refusal caused by our setup (`auth`, `collect_not_allowed`, `collector_not_allowed`) leaves the order `COLLECTING` with one hourly alert; only a 404 for our request parks it in `NEEDS_REVIEW`. `POST /sell/orders/:id/cancel` closes the window at once. Then the payout locks a CeyPay USDT quote (bookkeeping, and it marks the attempt) and creates the off-ramp from our LKR float for exactly `amount_lkr` (`floatCurrency: 'LKR'`, no `fxLockId`; `externalRef` = order id, CeyPay dedupes on it), with the Travel Rule provenance CeyPay requires (`PREFUNDED_FLOAT`, source VASP `Bitcoin Deepa`, `SELF`). A 422 saying the member predates CeyPay's originator records re-posts the member (below) and tries once more; a member whose KYC can't supply one is refunded with a `stopped` alert. The update to `SATS_COLLECTED` also counts payout attempt 1 (`retry_count = 1`, `last_retry_at`), so the retry cron can't start a second payout next to confirm's; every later attempt is claimed with the backoff in its `WHERE` (`payoutAttemptDue`). The member's `user` row is locked `FOR NO KEY UPDATE` (a plain `FOR UPDATE` deadlocks with a new quote's insert). The user always gets the LKR we quoted; CeyPay's USDT numbers are bookkeeping (it pays from our prefunded LKR float)
   - **Statuses** (`sell_order.status`, forward-only conditional updates): `QUOTED` → `COLLECTING` → `SATS_COLLECTED` → `PAYOUT_PENDING` → `COMPLETED`; `QUOTED`/`COLLECTING` → `EXPIRED` (nothing moved); payout failure → `REFUNDING` → `REFUNDED` (full sats back, memo `sell-refund:<id>`; a refund above the bot's approval threshold (202) stays `REFUNDING` with `refund_send_id` and the 1-min cron `syncRefundApprovals` follows `/send/status/{id}`: executed → `REFUNDED` + the member is told, rejected/expired/404 → `NEEDS_REVIEW` + alert, still waiting after 25 h → reported once a day); any unknown transfer outcome (refund timeout or 5xx, payout retries exhausted, a collect request the bot no longer knows, `COLLECTING` 30 min past its deadline (2 min for orders from before collect requests) or `REFUNDING` > 5 min without a `refund_send_id`, `SATS_COLLECTED` with no attempts left > 5 min) → `NEEDS_REVIEW` + Telegram alert, never retried automatically. A payout **refused** after an earlier attempt that got no answer is also `NEEDS_REVIEW`, not refunded: that attempt may have created the payout, and the refusal can come before CeyPay looks at the `externalRef` (our bank-account check, the quote call, its auth guards). `fx_lock_id` is stored just before the off-ramp request, so an order that still has one from an earlier attempt is such an order. A `COMPLETED` webhook for a refunded order alerts (member may have both)
   - **CeyPay webhook** `POST /sell/ceypay-webhook`: ED25519 (`CEYPAY_WEBHOOK_PUBLIC_KEY`) over `X-Webhook-Timestamp` (ms, ±5 min) + raw body. Bound to the order by `externalRef` + `paymentId`. Crons: expire quotes (1 min), sync collect requests (10s), retry payout creation with 2^n min backoff up to 5 attempts (30s), poll CeyPay for `PAYOUT_PENDING` older than 10 min (5 min), follow refunds awaiting bot approval (1 min), stuck `COLLECTING`/`REFUNDING`/out-of-attempts `SATS_COLLECTED` → `NEEDS_REVIEW` (1 min), alert once on a payout pending > 2 h (10 min). Unknown webhook event types are acknowledged and ignored
   - **Originator record** (`ceypay/originator.ts`, `CeyPayOriginatorService`): CeyPay keeps each member's identity for the Travel Rule, so `POST /v1/aggregator/user` carries it, built from the member's approved Didit decision (a session a reviewer approved counts even though its ID check keeps its `In Review`/`Declined` status; an ID check Didit approved itself is preferred) (name, date of birth, NIC/passport number, nationality alpha-2, address; the profile address only when the ID has none; `cddStatus: VERIFIED`, `cddReference` = Didit session). Posted on every bank approve (an unusable ID answers 422, account stays pending). Other documents than NIC/passport (or a Sri Lankan driving licence, which carries the NIC number) can't be posted. Members registered before this: `bun run backfill:ceypay-originators` (dry run; `--execute` posts)
   - **CeyPay client** (`src/modules/ceypay/`): aggregator API, `x-api-key` (key id) + `x-timestamp` (ms) + `x-signature` = hex HMAC-SHA256 with key `sha256hex(secret)` over `ts + METHOD + path?query + body`. `CeyPayError.outcomeUnknown` = no response/5xx/429
   - **R2** (`src/modules/storage/`): private bucket; statements are only ever reached through 5-minute presigned URLs (bucket CORS must allow PUT from the TMA origin)

13. **Buy Module** (`src/modules/buy/`) - one-time BTC buys: one PayHere checkout (no recurrence) for a custom whole-LKR amount
   - `POST /buy/payhere-link` stores a `buy_order` with `kind = ONE_TIME`, `amount`, `currency` (no package) and returns a one-off checkout link (no `recurrence`/`duration`). KYC required, and the checkout's contact details (see Contact details below); allowed alongside an active subscription
   - **Limits** (`src/common/buy-limits.ts`): `BUY_MIN_LKR` (100), `BUY_MAX_LKR` (100,000) per buy, `BUY_DAILY_MAX_LKR` (250,000) per member over a rolling 24h = paid ONE_TIME PENDING/SUCCESS/CHARGEBACK payments **plus unpaid checkouts that haven't expired** (reserved). Each checkout expires after `BUY_ORDER_TTL_MINUTES` (30); PayHere has no link expiry, so this is ours. `BUY_LINKS_PER_HOUR` (10) checkouts per member per hour, else 429 (counted from `buy_order`)
   - **Holds:** PayHere can't stop a checkout being paid late or twice, so when a one-time payment becomes SUCCESS the webhook re-checks: paid twice, paid after `expires_at` + 10 min, or the member's 24h total over the limit → `transaction.hold_reason` is set and a Telegram alert goes out. The member's `user` row is locked first (`FOR NO KEY UPDATE`), so two payments arriving together can't both skip these checks. Settlement skips held rows; `POST /transaction/release-hold/:paymentId` (`x-admin-key`) releases one (or refund it in PayHere, then mark it refunded on the review page: `refunded_at`, which takes it off the queues and the unsettled totals while `hold_reason` keeps settlement off it). The order view shows `held: true` (`refunded: true` instead once marked refunded)
   - Same fees as subscriptions (`src/common/buy-fees.ts`, used by the webhook too). The webhook, pricing, backfill and settlement are shared: a notification **without `subscription_id`** goes to `handleOneTimeNotification`, which requires a ONE_TIME order and the signed amount/currency to equal the order's; a ONE_TIME order with a `subscription_id` (payer added recurrence) is rejected and alerted; it is never cancelled automatically (`subscription_id` isn't signed, so it could be someone else's) - a human checks it in PayHere and cancels/refunds
   - Settlement confirms one-time payments with PayHere's Retrieval API (`getPaymentsByOrderId`, `GET /merchant/v1/payment/search?order_id=`); memo `One-time BTC purchase (Ref: <payment_id>)`

14. **P2P Module** (`src/modules/p2p/`) - users send sats from their **own** bot wallet to another bot user, relayed to the bot's `/api/v1/p2p` (bot `dev`: `docs/dca-backend-integration.md` §5-6, `docs/p2p-api.md`). The bot's `/api/v1/init` (creates the wallet of a Telegram member, so X-BDB-User can name them) is called by every login (see Auth Module), not by the app
   - **Switch:** on by default; `P2P_ENABLED=false` is the off-switch, and without `BITCOINDEEPA_PRIVATE_KEY_PEM` it's off too (`isP2pEnabled`/`P2pEnabledGuard`, 503; a startup warning says so). Any signed-in user (no KYC): it's their own wallet; the bot checks they have one and enforces its limits (100k/transfer, 500k/day, Confirm in the bot chat above 50k/day, 10 sends/min)
   - **Routes:** `GET /p2p/me` (balance, limits), `POST /p2p/resolve { to }` (our DB, not the bot: a Bitcoin Deepa @username → `{ telegram_id, username, name (masked "Nimal S.", from `kyc_full_name` or the Telegram name), avatar_seed }`; 404 `recipient_not_found`, 400 `invalid_username` / `cannot_send_to_self`; no Telegram credential needed), `POST /p2p/send { to_telegram_id, amount, memo?, idempotency_key }` (200 completed/failed, 202 awaiting_confirmation/processing/in_flight), `GET /p2p/transfers/:id` (`p2p-<hex>`)
   - **Who:** the request's wallet (`requestBotUser(user)`: the Mini App's Telegram account, or the web tab's `X-Wallet-Id`; 409 `wallet_required` without one), sent as `X-BDB-User` (`botUserOf`: a member's own Telegram wallet by `user.id`, i.e. the account ID or, on a row not re-keyed yet, the Telegram ID; another Telegram account's by its account ID; a web wallet by its account ID). Every bot call names members this way (`botUserRef` / `botUserSelector` in `member-id.ts`): balance, history, collect payer, `/send` `to`. Telegram DMs (`notifyUser`) go to `user.telegram_id`, so only to members with Telegram. A missing bot wallet is made again on the spot only for a web wallet we have a row for (a repair; never a new wallet); a Telegram wallet gets `relogin_required` (it comes from `/init`). Members without Telegram can't be found as send recipients yet (`/p2p/send` takes `to_telegram_id`). No Telegram credential after login and no login-age limit: our session decides. The bot key signs these calls too, so if it leaks it can pay from any linked user's wallet up to the bot's `daily_limit` (passkeys are planned on the bot), as well as from the DCA wallet: keep it in the secret store, one per environment. The `ENABLE_AUTH=false` mock user can't use P2P
   - **Signing:** `P2pBotClient` with `BITCOINDEEPA_PRIVATE_KEY_PEM`, the same key as the send API (so its public key must be both the wallet's `ed25519_public_key` and the bot's `api.p2p.service_public_key`). `/api/v1/init`: `BDB-P2P-ED25519-V1` with `sha256(credential)` and the `X-Telegram-Init-Data`/`X-Telegram-ID-Token` header. Everything else: `BDB-P2P-ED25519-V2` with the Telegram ID on line 7 and `X-BDB-User`, no Telegram header (`bot-signer.ts`, shared with the send API). The bot rejects V1 on `/p2p/*`, so the bot and this backend deploy together. Bodies are built from the documented fields only (the bot rejects unknown fields)
   - **Errors:** the bot's `403 sender_not_found` (no wallet for that `X-BDB-User`; older bots: `login_required`) → our `403 relogin_required` (not 401: our session is fine; logging in again makes the wallet). For a web wallet we have a row for, the relay first makes it again (`POST /api/v1/wallet`) and retries the call once; if the bot won't make it (app wallets off, rate limited) → 503 `wallet_unavailable`. 401 is only ever our own session. A 401 on an X-BDB-User call, `bad_service_signature`, `forbidden` or a plain-text 403 is our config → 502 `p2p_unavailable` + hourly alert. On init, the bot refusing the credential is 403 `credential_rejected`. The bot's other `{code, message}` 4xx pass through (messages are user-facing). No answer/5xx on send → 502 `outcome_unknown` (retry with the same key is safe); on reads → 503

15. **MCP Module** (`src/modules/mcp/`, ported from CeyPay-BE) - read-only DB MCP for admins, added in Claude as a custom connector (`docs/mcp.md`). Off unless `MCP_DB_ENABLED=true`
   - `POST /mcp` (Streamable HTTP, stateless; GET/DELETE 405). `serverInfo` has title `Bitcoin Deepa` and `icons` = `MCP_RESOURCE_URL`'s origin + `/icon.png` (the app icon, `src/modules/brand/`, also `/favicon.ico`; public). claude.ai shows a custom connector's icon from Google's favicon of the apex domain (bitcoindeepa.com, the website), not from these. Tools: `list_tables`, `describe_table`, `get_schema`, `query`, `explain` (`mcp-db-tools.util.ts`)
   - **Sign-in = admin login.** The admin Better Auth is also an OAuth 2.1 server (`@better-auth/mcp` + the jwt plugin, `mcpOAuthPlugins` in `admin-auth.config.ts`; tables `admin_jwks`, `admin_oauth_*`). A 401 from `/mcp` points at `/.well-known/oauth-protected-resource/mcp`; the issuer is `BASE_URL/api/admin-auth` and its discovery documents are relayed at `/.well-known/oauth-authorization-server/api/admin-auth` (`McpOAuthMetadataController`). Claude sends the admin to the dashboard's `/login`, then `/oauth/consent` (once per client)
   - **Claude needs no client setup:** it signs in with its Client ID Metadata Document (CIMD, `@better-auth/cimd`, profile `mcp-2026-07-28`): the client_id is an https URL on claude.ai (`/oauth/mcp-oauth-client-metadata` for the apps, `/oauth/claude-code-client-metadata` for Claude Code, loopback on any port) and the code only goes to that document's redirect URIs. Only documents on `MCP_OAUTH_CLIENT_METADATA_ORIGINS` are fetched (default `https://claude.ai,https://claude.com`; empty = none). The AS metadata must keep `client_id_metadata_document_supported: true` and `none` in `token_endpoint_auth_methods_supported`, or Claude asks for a client ID
   - No dynamic registration and no client changes through the API (`clientPrivileges`). Other clients are public (PKCE) and created with `bun run mcp:client:create --email <admin>` (signs in as that admin); `McpAuthGuard` only accepts JWT access tokens with `aud` = `MCP_RESOURCE_URL` and `azp` either a CIMD URL on an allowed origin or in `MCP_OAUTH_ALLOWED_CLIENT_IDS` (`isAllowedMcpClient`), then re-reads the admin every request (gone, not `admin`, or banned → 403)
   - **Two locks on what is read:** the SQL is parsed (libpg-query) and checked (`mcp-sql-guard.util.ts`: one SELECT, no writes/locks/INTO, public tables only, no credential columns or blocked tables, no dangerous functions), then runs in a READ ONLY rolled-back transaction as the Postgres login `bitcoindeepa_mcp` (`mcp-grant.util.ts`), which has SELECT on every table except `EXTRA_SENSITIVE_TABLES` and never on credential columns (`isSensitiveColumn`: `*_hash`, `*_secret`, `*_token`, `token`, `password`, `private_key`, `*challenge`, `code_verifier`, ...). Its password is HMAC(`MCP_PG_PW`); `McpDbService` creates the role and re-syncs the grants on every boot (the app's DB user needs `CREATEROLE`)
   - **New tables:** readable through MCP from the next boot. Name credential columns so `isSensitiveColumn` hides them, or add the table to `EXTRA_SENSITIVE_TABLES`
   - Every tool call (refused ones too) goes to the audit trail (`audit_log`, source `MCP`, entity `mcp_request`: admin, client, tool, SQL, params, row count or error; never results)

### Database Schema

**Tables:**
- `package`: Subscription packages (UUID PK, name, frequency, amount, currency)
- `user_session`: user-app sessions (SHA-256 of the token, `kind` web/miniapp, idle + absolute expiry, `revoked_at`, `unlocked_at` = when it last unlocked with a passkey, `webauthn_challenge*` = its pending WebAuthn challenge)
- `user_passkey`: WebAuthn passkeys (credential id, public key, counter, transports, name, last used)
- `passkey_login_attempt`: passkey sign-ins in progress (challenge; single use, 5 min)
- `telegram_login_attempt`: unused since the web Telegram login was removed (no longer written or cleaned; drop it in a later release)
- `user`: User profiles (`id` = the member's account ID, the same value as `account_id`: the UUID the bot also uses for their wallet, uuidv5 of the Telegram ID for Telegram members, a random v4 for members who joined without Telegram (`src/modules/user/member-id.ts`). Rows not re-keyed yet (`rekey:members`) still have the Telegram ID as `id`. Every FK to it is `ON UPDATE CASCADE`. `telegram_id` (bigint, unique, null without Telegram: a delivery address, never a member id), `ceypass_link_id` (their CeyPass link, `lnk_...`), `ceypass_state` (null, `needs_reconnect` or `on_hold`: CeyPass account events), `retired_at`/`retired_into` (folded into another member by the CeyPass switchover: can't sign in), `telegram_question` (`'pending'`: ask this CeyPass member whether they use Telegram), `passkey_lock_on_open` (web app asks for the passkey on open, default true), `telegram_sub` (the removed web Telegram login's OIDC sub, nullable unique, no longer written), personal info, address, KYC status and verification data, `avatar_seed`, `username`: the member's own Bitcoin Deepa @username, unique, lower-case, CHECK `^[a-z][a-z0-9_]{2,19}$`, claimed once; `tg_username`: their Telegram username as Telegram sent it at the last login (Mini App `user.username`, web `preferred_username`, null when none; updated on every login, not unique, for ops logs only). On the request user these are `username` (app) and `tgUsername` (Telegram); a legacy JWT's username is the Telegram one)
- `subscription`: Subscriptions (PayHere sub ID as PK, user ID, package ID, is_active). How a plan ended: `ended_at`, `ended_reason` (`SWITCHED`, `DUPLICATE`, `CANCELLED_BY_MEMBER`, `STOPPED_BY_PAYHERE`; null while active and for plans ended before these were recorded), `replaced_by_payhere_sub_id` (the plan that replaced it in a switch: what happened, where `buy_order.replaces_payhere_sub_id` is what was asked) and `payhere_cancelled_at` (PayHere confirmed it stopped billing: its cancel API said yes, or it notified us the plan stopped). Set them wherever a plan is turned off
- `transaction`: Payment records (PayHere pay ID as PK, `kind` RECURRING/ONE_TIME, `transfer_memo` (the bot memo its sats are sent with), `user_id` (owner - read paths, settlement and admin use this, not the subscription), subscription ID (recurring only), `payhere_order_id` (one-time only), status, Bitcoin price, satoshis purchased, fee tracking, timestamps)
- `buy_order`: Every checkout we start (order_id → user; `kind`; package for RECURRING, amount + currency for ONE_TIME; `replaces_payhere_sub_id` = the plan a switch checkout replaces)
- `user_bank_account`: Payout bank accounts (status PENDING_REVIEW/VERIFIED/REJECTED, statement R2 key, name-match score, reviewer, CeyPay bank id). `user.ceypay_user_id` links the user to CeyPay
- `exchange_rate_log`: BTC/LKR rate history (BTC/USD, USDT/LKR, BTC/LKR, `is_active` = the current row, at most one)
- `sell_order`: Sell orders (sats, gross LKR, fee LKR, bank charge LKR, BTC/LKR rate, promised LKR, CeyPay quote/payment ids, bank ref, status, retries)
- `admin_jwks`, `admin_oauth_*`: OAuth server for the DB MCP (signing keys, clients, tokens, consents; Better Auth's schema in snake_case)
- `audit_log`: the audit trail (action READ/CREATE/UPDATE/DELETE/SIGN_IN/SIGN_OUT/CONSENT, entity type + id, source ADMIN/MCP, admin, `actor_email`, `succeeded`, `snapshot` jsonb, IP, user agent)

**Relationships:**
- Users → Subscriptions (1:many)
- Packages → Subscriptions (1:many)
- Subscriptions → Transactions (1:many, recurring)
- Users → Transactions (1:many, `transaction.user_id`)

## Development Workflow

### Setup Commands
```bash
# Install dependencies
bun install

# Database setup
bun run migrate          # Run migrations
bun run seed            # Seed initial data
bun run db:reset        # Full database reset (rollback + migrate + seed)

# Environment setup
cp .env.template .env  # Configure environment variables
```

### Tests
```bash
bun run test            # unit tests (src/**/*.spec.ts), no dependencies
TEST_DATABASE_URL=postgresql://bd_test:bd_test@localhost:5433/bitcoindeepa_dca \
TEST_REDIS_URL=redis://localhost:6380 \
bun run test:e2e        # e2e against a disposable Postgres/Redis (see test/README.md)
```
- Jest + `@nestjs/testing` + supertest. E2E boots the real `AppModule` via `configureApp()` (`src/app.setup.ts`, shared with `main.ts`) and stubs external services in `test/support/test-app.ts`.
- E2E tests truncate tables and refuse to run against the `.env` database. Put new unit tests next to the code (`*.spec.ts`), new flows in `test/*.e2e-spec.ts`.
- CI: `.github/workflows/test.yml` runs the migration order check, tsc, unit and e2e (Postgres + Redis services) on every PR.
- Branches: features go to `dev`; hotfixes go to `main`. Every push to `main` makes `.github/workflows/backmerge.yml` open (or update) a `backmerge/main-into-dev` PR into `dev`: merge it with a merge commit, and resolve conflicts on that branch keeping every check from `main`. Set the `BACKMERGE_TOKEN` secret so CI runs on that PR automatically.

### Development Commands
```bash
# Start development server
bun run start:dev       # Watch mode

# Production
bun run start:prod      # Production mode

# Code quality
bun run lint           # ESLint with auto-fix
bun run prettier       # Format code

# Database operations
bun run migrate:rollback  # Rollback all migrations

# One-off backfills (dry run by default, --execute writes)
bun run rekey:members            # user.id = account ID for Telegram members still keyed by Telegram ID (one short transaction each; idempotent; safe while serving; run after the release with migration 20261214000004 AND after the bot's dev → main release: it first asks the bot GET /api/v1/p2p/me by account ID, and --execute refuses unless the bot found the member; --bot-accepts-account-ids only when the bot can't be asked from here and its release was checked by hand)
bun run backfill:payhere-orders  # bind old subscriptions to their PayHere order_id
bun run backfill:kyc-names       # store the verified ID name for already-approved members

# DB MCP: register an OAuth client for a client other than Claude; prints the client ID
bun run mcp:client:create --email <admin email>
```

## Environment Variables

### Required Configuration
```bash
# Database
DATABASE_URL=postgresql://user:pass@localhost:5432/dbname

# Telegram Authentication
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
APP_URL=https://app.example.com  # user app origin (credentialed CORS, cookie Origin check, login return, passkey origin); required in production
WEBAUTHN_RP_ID=  # Optional: domain passkeys are bound to (default APP_URL's host); changing it orphans existing passkeys
APP_COOKIE_SAME_SITE=  # dev/staging only: 'none' when the app and API are on different sites
TELEGRAM_OIDC_CLIENT_ID=8219648988  # Optional: bot ID, only for the legacy POST /auth/telegram-oidc JWT login
CEYPASS_API_KEY=  # Optional: CeyPass server API key (ak_live_<id>.sk_live_<secret>); with CEYPASS_CLIENT_ID, links known members at Mini App launch and moves KYC to CeyPass
CEYPASS_WEBHOOK_SECRET=  # CeyPass webhook signing secret (webhook URL BASE_URL/ceypass/webhook)
TRUST_PROXY=1  # proxy hops (or IPs/CIDRs) in front of us, for req.ip; required in production
LEGACY_JWT_ISSUE=true  # false = legacy JWT logins answer 410
JWT_SECRET=your_jwt_secret_key  # Required until the legacy JWT path is removed
ADMIN_API_KEY=your_admin_key  # Required for internal endpoints (x-admin-key header)
BETTER_AUTH_SECRET=...  # Admin dashboard auth, >= 32 chars (required in production)
BASE_URL=https://api.example.com  # Public URL of this API (required in production)
BETTER_AUTH_URL=  # Optional, defaults to BASE_URL
ADMIN_APP_URL=https://admin.example.com  # Admin dashboard origin(s), comma-separated (required in production)
ADMIN_COOKIE_SAME_SITE=  # Optional, dev/staging only: 'none' for a dashboard on another site (default lax)
MCP_DB_ENABLED=  # 'true' mounts the read-only DB MCP (POST /mcp); then MCP_RESOURCE_URL (…/mcp) and MCP_PG_PW (>= 32 chars) are required
MCP_OAUTH_CLIENT_METADATA_ORIGINS=  # Optional: who may host a CIMD client document (default https://claude.ai,https://claude.com; empty = none)
MCP_OAUTH_ALLOWED_CLIENT_IDS=  # Optional: pre-registered OAuth clients other than Claude (bun run mcp:client:create)
ENABLE_AUTH=true  # Set to 'false' for development (bypasses auth)

# PayHere Integration
PAYHERE_MERCHANT_ID=your_merchant_id
PAYHERE_MERCHANT_SECRET=your_merchant_secret
PAYHERE_APP_ID=your_app_id
PAYHERE_APP_SECRET=your_app_secret
PAYHERE_ENV=sandbox  # or live

# Bitcoin DCA Configuration
ENABLE_BITCOIN_TRACKING=true  # Set to 'false' to disable Bitcoin calculations
COINMARKETCAP_API_KEY=your_cmc_api_key  # wallet 24h change only (display)
BTC_PRICE_CACHE_TTL=300  # 24h change cache in seconds (default: 300)
EXCHANGE_RATE_FALLBACK_MAX_AGE_SECONDS=180  # Optional: max age of the logged rate used when the live price is down (default 180, max 900, 0 = never)

# Fee Configuration
PAYHERE_FEE_BASIS_POINTS=100  # Payment processor fee (1 bp = 0.01%)
BITCOINDEEPA_FEE_BASIS_POINTS=100  # Platform fee

# Didit KYC Integration
DIDIT_API_KEY=your_didit_api_key  # Required for KYC verification
DIDIT_BASE_URL=https://verification.didit.me  # Didit API base URL (v3 sessions API)
DIDIT_WEBHOOK_SECRET=your_webhook_secret  # Required in production; optional in dev
DIDIT_CALLBACK_BASE_URL=https://your-app-domain.com  # Your application base URL for webhook callbacks
DIDIT_CONSOLE_PATH=https://business.didit.me/console/<org>/<app>/users  # Optional: session links in Lark messages
LARK_KYC_WEBHOOK_URL=  # Optional: Lark KYC group custom bot; a card when a session goes In Review
LARK_KYC_WEBHOOK_SECRET=  # Optional: the bot's signing secret, if signature verification is on

# One-time buys (optional; defaults shown)
BUY_MIN_LKR=100
BUY_MAX_LKR=100000
BUY_DAILY_MAX_LKR=250000
BUY_ORDER_TTL_MINUTES=30
BUY_LINKS_PER_HOUR=10

# Sell flow (required in production)
BITCOINDEEPA_SELL_FEE_BASIS_POINTS=100  # taken off the LKR amount
SELL_BANK_CHARGE_LKR=30  # Optional: flat bank charge per sale, after the fee (0-1000, 2dp; default 30)
SELL_QUOTE_TTL_SECONDS=60
SELL_COLLECT_WINDOW_SECONDS=300  # Optional: time to approve the payment after confirming (60-900)
SELL_MIN_SATS=1000
CEYPAY_API_URL=https://api.ceypay.io  # CEYPAY_API_* required in production even with selling off (prices buys/DCA)
CEYPAY_API_KEY_ID=ak_live_...  # BitcoinDeepa's CeyPay merchant must be account_type AGGREGATOR
CEYPAY_API_SECRET=sk_live_...
CEYPAY_WEBHOOK_PUBLIC_KEY=...  # ED25519 public key (PEM, or base64 DER)
CEYPAY_WEBHOOK_URL=  # Optional, defaults to BASE_URL/sell/ceypay-webhook
R2_ACCOUNT_ID=... R2_ACCESS_KEY_ID=... R2_SECRET_ACCESS_KEY=... R2_BUCKET=...
ADMIN_DASHBOARD_URL=  # Optional, Telegram alert links; defaults to the first ADMIN_APP_URL

# Telegram ops log (group LOG_GROUP_ID)
LOG_TOPIC_ID=  # topic for routine logs
ALERT_TOPIC_ID=  # Optional: topic for alerts that need a human (logAlert); defaults to LOG_TOPIC_ID

# Server
PORT=3000
```

## API Endpoints Reference

**Authentication Coverage:**
- All endpoints requiring user context are protected with `@UseGuards(ConditionalAuthGuard)`
- Public endpoints: Package listing, PayHere webhook, Telegram authentication, `GET /price`
- Protected endpoints: User creation, subscription management, transaction history

### Price (public)
- `GET /price` - `{ btcLkr, btcUsd, usdtLkr }` from `getBtcLkrRate()` (cached), no auth, for the website's sats converter and ticker. `Cache-Control: public, max-age=30`; 503 (uncached) while either rate is down. An estimate only, never a quote

### Stats (public)
- `GET /stats/members` - `{ count }`: everyone with a Bitcoin Deepa wallet, the bot's `users.with_wallet` from its analytics API (`GET /api/v1/analytics/stats`, `BitcoinDeepaService.getMembersWithWallet`; not `users.total`, which also counts people only tipped who never started the bot). No auth, per-IP limit (`AuthRateLimiter` `stats`, 60/min). Cached 10 min in Redis (`dca:stats:members`, one bot call per 10 min whatever the traffic); when the bot can't answer, the last count it gave (`dca:stats:members:last`, kept a year), and no bot call for 60 s after a failure (`dca:stats:members:down`: a down bot can take 10 s per call); `null` only before the first. For the app's welcome screen ("Members joined"). The bot needs our public key under `api.analytics.api_keys.<BITCOINDEEPA_ANALYTICS_KEY_ID>.ed25519_public_key` (default id `bitcoindeepa-app`) and `api.analytics.enabled: true`

### Authentication
- `GET /auth/telegram/start`, `GET /auth/telegram/callback` - removed web Telegram login: redirect to `APP_URL/?login_error=telegram_web_login_removed` (the web is CeyPass + passkey)
- `POST /auth/passkey/options`, `POST /auth/passkey/login { attempt_id, response }` - web sign-in with a passkey (sets the session cookie; 400 `challenge_expired` / `passkey_not_verified`, 503 `passkey_unavailable` without `APP_URL`)
- `POST /auth/telegram/miniapp` - Mini App login: initData → session token. It finds the member by `telegram_id` (or creates one with `id` = account ID), refreshes `first_name`/`last_name`/`tg_username`, and links the bot wallet (`/init`); the session works with this Telegram account's wallet (`walletJoinError` is always null now)
- `GET /auth/ceypass` - `{ enabled, kyc, bank_accounts, required, manage_url }`: Sign in with CeyPass is on (`CEYPASS_CLIENT_ID` set); `kyc` / `bank_accounts` = verification and linked members' bank accounts run on CeyPass (`CEYPASS_API_KEY` too); `required` = Mini App members must connect CeyPass first (`enabled` and `CEYPASS_API_KEY`, same as `kyc`); `manage_url` = `CEYPASS_URL` + `/profile` (name, emails, identity verification and bank accounts; the app's "Manage in CeyPass" link; null while `enabled` is false); public, the app shows only what works
- `GET /auth/ceypass/start?return_to=`, `GET /auth/ceypass/callback` - Sign in with CeyPass (OIDC redirect), sets the session cookie
- `POST /auth/ceypass/connect { return_to }` → `{ url }` - connect CeyPass to the signed-in member (unlocked web session, or a Mini App session: then `url` is a one-time `GET /auth/ceypass/miniapp-start?ticket=` link to open in its webview); `DELETE /auth/ceypass` - always 409 `ceypass_required` (members can't disconnect CeyPass); `POST /auth/ceypass/admin-disconnect/:userId` - support does it (`x-admin-key`)
- `GET /auth/me` - current user (`id`, `telegram_id` = the same member id under its old name, `account_id`, `username`) and session kind (authenticated)
- `POST /auth/logout`, `POST /auth/logout-all` - revoke this session / every session (authenticated)
- Legacy: `POST /auth/telegram`, `POST /auth/telegram-oidc` - 7-day JWT; 410 once `LEGACY_JWT_ISSUE=false`

### Passkeys (web/PWA only)
- `GET /passkey` - `{ enabled, unlocked, available, lock_on_open, passkeys: [{ id, name, created_at, last_used_at }] }` for this session (`available` = a web session and `APP_URL` set; `lock_on_open` = ask for the passkey when the app opens)
- `PATCH /passkey/settings { lock_on_open: boolean }` - ask (or not) for the passkey when the web app opens; returns the status. Off needs an unlocked session; 404 `passkey_not_set` without a passkey
- `POST /passkey/register/options` → creation options; `POST /passkey/register { response, name? }` - add one (unlocks this session). With one already, needs an unlocked session
- `POST /passkey/unlock/options` → request options; `POST /passkey/unlock { response }` - unlock this session
- `POST /passkey/approve/options { action: 'p2p_send', to_telegram_id, amount, idempotency_key }` or `{ action: 'sell_pay', order_id }` → request options for one approval (send the response in `X-Passkey-Assertion` with that request)
- `DELETE /passkey/:id` - remove one (unlocked web session); the last one turns the lock off
- `POST /passkey/admin-reset/:userId` - support removes all of a member's passkeys (`x-admin-key`; 404 when none)
- Codes: `passkey_unavailable` (403 Mini App, 503 no `APP_URL`), `passkey_required` (403), `challenge_expired`, `passkey_not_verified`, `passkey_exists`, `passkey_limit` (400, max 10), `passkey_not_set` (404), `passkey_setup_required` / `passkey_approval_required` (403, sends and sale payments). Legacy JWT: 403 `relogin_required`

### User Management
- `POST /user` - the old profile form: saves nothing, 410 `profile_managed_by_ceypass` (CeyPass holds name, email and address; the checkout asks for the rest)
- `PUT /user/checkout-details { phone?, address?, city? }` - the checkout step: saves what a checkout's 409 `checkout_details_required` asked for (`phone` `+94` + 9 digits; `address` and `city` together) → `{ missing }` (what is still missing; `email` = confirm it on CeyPass)
- `GET /user/me` - Get current user profile, including `is_profile_complete` (always true now, for older apps) and `avatar_seed` (authenticated). `telegram_id` is the real Telegram ID (`user.telegram_id`, or an old-shape `id` on a row without it), so null means only "joined without Telegram"
- `GET /user/username/availability?username=` - `{ username, available, reason }` (normalized: trim, leading `@` stripped, lower-case; reasons: format, reserved, taken). Rules in `src/modules/user/username.ts` (same as CeyFi's handles)
- `POST /user/username` - `{ username }` claims the member's Bitcoin Deepa @username (separate from the Telegram username). Anyone signed in, **once**: 409 when they already have one, or it's reserved/taken (the unique index settles a race). There is no change endpoint. Returns the profile like `/user/me`
- `POST /user/telegram-question { answer: 'yes' | 'no' }` - answers "do you also use Telegram?" (`telegram_question` on `/user/me`, `'pending'` for members who joined with Sign in with CeyPass); either answer clears it; returns the profile like `/user/me`
- `PATCH /user/avatar` - `{ seed }` (1-64 of `[A-Za-z0-9_-]`) saves the seed of the user's DiceBear avatar (the app draws it; null until set, when the app draws it from the Telegram id); returns the profile like `/user/me` (authenticated)
- `GET /user/exists/:telegramId` - Check if someone with this Telegram ID has signed up (by `telegram_id`; public)
- `POST /user/kyc/initiate { returnTo? }` - Start (or resume) verification on CeyPass; back to `APP_URL` + `returnTo` (default `/verification`) `?kyc=done` once done (authenticated; 410 `kyc_moved_to_ceypass` while CeyPass is off)
- `GET /user/kyc/status` - Current KYC status, read live from CeyPass (authenticated; `session_id`/`url` null)

### Packages
- `GET /package` - List available subscription packages

### Subscriptions
- `GET /subscription/current` - Get user's current subscription (authenticated)
- `POST /subscription/payhere-link { package_id, switch? }` - Generate PayHere payment link (authenticated, **requires KYC verification**). With an active plan: 409 unless `switch: true` (409 too for the same package); a switch checkout stores `buy_order.replaces_payhere_sub_id`, and the old plan keeps running until the new one's first SUCCESS
- `POST /subscription/cancel` - Cancel active subscription (authenticated)

### KYC Verification
- `POST /didit/webhook` - Didit webhook for KYC status updates (public)
- `POST /ceypass/webhook` - CeyPass webhook (`kyc.updated`, `bank_account.updated`, `consent.revoked`, `user.deleted`, `user.suspended`, `user.restored`; public, HMAC-signed)

### Admin dashboard
- `/api/admin-auth/*` - Better Auth endpoints (`sign-in/email`, `sign-out`, `get-session`, ...)
- `GET /admin/me` - Current admin with `role`, `roleId`, `isSuperAdmin`, `permissions` and the feature list (admin session cookie)
- `GET /admin/analytics/summary` - Users, KYC, subscriptions and settled SUCCESS-payment totals (LKR, fees, sats), plus `unsettled` (SUCCESS payments whose sats weren't sent: count, LKR, sats)
- `GET /admin/analytics/summary` also returns `sells` (COMPLETED sales: count, LKR paid out (all time and last 30 days), gross, fees, sats; plus `inFlight` and `needsReview` counts)
- `GET /admin/analytics/daily?days=7|30|90` - Zero-filled daily settled LKR, payment count, unsettled LKR, new users, and `soldLkr`/`sales` (sales completed that day) (Asia/Colombo days)
- `GET /admin/analytics/breakdowns?days=7|30|90` - `{ kyc, activePlans, sellStatuses }`: members per KYC status, active subscriptions per package, sell orders created in the window per status
- `GET /admin/analytics/price` - Live BTC/LKR (`getBtcLkrRate`, with BTC/USD and USDT/LKR) and the buy and sell fees; `available: false` with null rates while the price is down (never 503)
- `GET /admin/sells?page=&pageSize=&status=&from=&to=&q=` - Paginated sell orders, newest first, with member (`id`, `telegramId`, `name`, `tgUsername`, `username`), LKR breakdown (gross, fee, bank charge, paid out), rate, collect state, failure reason and the payout bank (name + last 4 digits). `q` matches order id, member id, Telegram ID, name, Telegram username or app @username (leading `@` ignored); `from`/`to` are Sri Lanka days
- `GET /admin/analytics/buyers-vs-price?period=dip|24h|7d|30d|3m|1y|all&oneTimeOnly=true|false` - BTC/LKR price line (`exchange_rate_log`) with members' settled buys over it (grouped per member per bucket; day buckets start at midnight Sri Lanka time; a bucket with no priced payment yet isn't plotted), top buyers and totals; only handle + avatar seed + amounts; Redis-cached 20 s; `dip` = since the 7-day high
- `GET /admin/transactions?page=&pageSize=10|20|50|100&status=&kind=RECURRING|ONE_TIME&from=&to=&q=` - Paginated transactions, newest first, with member (`id`, `telegramId`, `name`, `tgUsername`, `username`), plan (null for one-time buys) and `kind`. `from`/`to` are inclusive YYYY-MM-DD days in Sri Lanka time; `q` matches payment id, member id, Telegram ID, name, Telegram username or app @username (leading `@` ignored). Returns `{ items, total, page, pageSize, pageCount }`
- `GET /admin/members?page=&pageSize=&kyc=&subscription=active|none&q=` - Paginated members, newest first, with `tgUsername`, `username`, active plan, settled SUCCESS-payment totals (LKR, sats) and unsettled LKR. `q` matches member id, Telegram ID (`telegram_id`), name, Telegram username, app @username (leading `@` ignored), email or phone. Each item has `telegramId` (null without Telegram), `retiredAt` and `retiredInto` (null unless retired by the CeyPass switchover; retired members are listed, not counted in analytics). The same `retiredAt`/`retiredInto` are on the member of sells, transactions and settlement reviews, and at the top level of bank reviews
- `GET /admin/iam/users`, `GET /admin/iam/users/:id` - Dashboard admins (`id`, `name`, `email`, `active`, `roleId`, `roleName`, `lastActiveAt`, `createdAt`), oldest first
- `GET /admin/iam/invites`, `POST /admin/iam/invites { email, name, roleId }`, `POST /admin/iam/invites/:id/resend`, `DELETE /admin/iam/invites/:id` - Invite an admin by email (409 for an existing admin or an open invite; 403 for a role above the caller's); returns `emailSent` and, when not sent, the `link`
- `POST /admin/invites/lookup { token }`, `POST /admin/invites/accept { token, password }` - The invitee's side (no session; 404 used/revoked, 410 expired, 409 when the email is already an admin, which closes the invite)
- `PATCH /admin/iam/users/:id/role { roleId | null }`, `PATCH /admin/iam/users/:id/active { active }` - Change role / deactivate (not yourself; 409 for the last active Super Admin; 403 on a Super Admin or a role above the caller's unless the caller is Super Admin)
- `GET /admin/iam/roles`, `GET /admin/iam/roles/features`, `GET /admin/iam/roles/:id`, `POST /admin/iam/roles { name, description?, permissions }`, `PATCH /admin/iam/roles/:id`, `DELETE /admin/iam/roles/:id` (409 while in use) - Roles and their `{ feature: { read, write } }` grants
- `GET /admin/audit-log?page=&pageSize=&source=ADMIN|MCP&action=&succeeded=true|false&from=&to=&q=` - The audit trail, newest first, with the admin. `q` matches admin email or name, entity id, IP, request path or MCP SQL; `from`/`to` are Sri Lanka days
- `GET /admin/liquidity` - Bitcoin Deepa's wallet balances (DCA hot wallet, Ceylon Cash multisig; sats, spendable, pots, LKR) and the DCA wallet's top-up plan (`status` ok/low/critical, owed, average daily outflow, low threshold, target, `suggestedTopUpSats`/`Lkr`, `daysOfCover`)

### DB MCP (`MCP_DB_ENABLED=true`)
- `POST /mcp` - read-only DB MCP (Bearer OAuth access token from the admin sign-in; 401 with `WWW-Authenticate: Bearer resource_metadata=...`)
- `GET /.well-known/oauth-protected-resource[/mcp]`, `GET /.well-known/oauth-authorization-server[/api/admin-auth]`, `GET /.well-known/openid-configuration[/api/admin-auth]` - OAuth discovery (public)
- `/api/admin-auth/oauth2/*` (`authorize`, `token`, `consent`, `userinfo`, `revoke`, ...), `/api/admin-auth/jwks` - the OAuth server (Better Auth)

### Bank accounts
- `GET /bank-accounts/banks` - Supported banks (CeyPay list, cached 1h)
- `GET /bank-accounts` - User's active bank accounts with review status (account number masked); for a member linked to CeyPass, the payout picker read live from CeyPass
- `POST /bank-accounts/statement-upload` - `{ contentType: application/pdf|image/jpeg|image/png, size <= 8MB }` → temporary presigned PUT URL + `key` (KYC required)
- `POST /bank-accounts` - `{ bankCode, accountNumber, accountName, statementKey }` → PENDING_REVIEW (KYC required; 409 `ceypass_bank_required` for a member linked to CeyPass)
- `POST /bank-accounts/ceypass-session { returnTo }` → `{ url }` - CeyPass's Add a bank account page (KYC, unlocked; 409 `ceypass_required` when not linked or the bank scopes weren't allowed)
- `POST /bank-accounts/ceypass/:ceypassId` - choose the payout account from the picker (KYC, unlocked; registered with CeyPay the first time)
- `DELETE /bank-accounts/:id` - Soft delete (409 while a sale on it is in flight; 409 `ceypass_bank_managed` for a CeyPass account)

### Sell (sats → LKR)
- `GET /sell/price` - Live BTC/LKR buying rate, fee, `minSats` and `maxSats` (estimate only)
- `POST /sell/quote` - `{ sats }` → `QUOTED` order (KYC + verified bank account)
- `POST /sell/orders/:id/confirm` - Ask the user to pay the sats (collect request); `COLLECTING` until they approve, then the CeyPay payout (KYC + verified bank account; 410 if expired)
- `POST /sell/orders/:id/pay` - Pay a `COLLECTING` sale from the app (P2P on; a real session, not a legacy JWT; 403 `relogin_required` like `/p2p/send`; 410 after the deadline)
- `POST /sell/orders/:id/cancel` - Cancel a sale not paid yet
- `GET /sell/orders`, `GET /sell/orders/:id` - User's sell orders
- `POST /sell/ceypay-webhook` - CeyPay off-ramp result (public, ED25519-signed)
- Admin: `GET /admin/bank-reviews?status=&page=&pageSize=&q=` (default PENDING_REVIEW, oldest first; each item has `userId` and `telegramId` at the top level; `q` matches member id, Telegram ID, names, usernames, account name or number), `GET /admin/bank-reviews/pending-count`, `GET /admin/bank-reviews/:id/statement` (5-min link), `POST /admin/bank-reviews/:id/approve`, `POST /admin/bank-reviews/:id/reject { reason }`; KYC (`kycStatus`, `verifiedName`) is read live per row: a member CeyPass can't be read for gets both null with `liveUnavailable: true` (one warning per page), never a failed page. Approve/reject on an inactive (replaced) account: 409 `bank_account_inactive`
- Admin: `GET /admin/settlement-reviews` (`{ total, stoppedSettlements, heldBuys, salesInReview, refundsAwaitingApproval, plansStillBilling }`, each `{ total, items }`, oldest first, 100 listed; `refundsAwaitingApproval` = sales `REFUNDING` with the bot's `refund_send_id`, approved in Telegram, with `overdue` (count) and each item flagged `overdue` after `REFUND_APPROVAL_OVERDUE_HOURS` (25); the review page lists them, the 3-hourly reminder doesn't (the sell cron alerts daily); members carry `telegramId`, `tgUsername` and `username`), `GET /admin/settlement-reviews/pending-count`, `POST /admin/settlement-reviews/payments/:paymentId/retry` (404 unless its settlement stopped), `POST /admin/settlement-reviews/payments/:paymentId/release-hold`, `POST /admin/settlement-reviews/payments/:paymentId/mark-refunded` (a held buy refunded in PayHere: sets `transaction.refunded_at`/`refunded_by`, keeps `hold_reason` so it is never settled; 404 unless held, unsettled and not yet marked), `POST /admin/settlement-reviews/plans/:subscriptionId/cancel { alreadyCancelled? }` (502 when PayHere refuses). Sales in `NEEDS_REVIEW` are listed only (no action yet)

### Buy (one-time)
- `GET /buy/price` - Live BTC/LKR, fee basis points and buy limits (estimate only)
- `POST /buy/payhere-link` - `{ amount_lkr }` (whole LKR) → `{ link, order_id }` (KYC required)
- `GET /buy/orders/:orderId` - The user's one-time order: `AWAITING_PAYMENT` or the payment status, sats, settled, `held`, `refunded`

### Transactions
- `POST /transaction/payhere-webhook` - PayHere webhook handler (public, MD5-signed)
- `POST /transaction/reset-retry-count/:paymentId` - Re-enable settlement for one payment after checking it on BitcoinDeepa (internal, requires `x-admin-key`)
- `POST /transaction/release-hold/:paymentId` - Let settlement pay a held one-time buy after a human checked it (internal, requires `x-admin-key`; 404 unless held and unsettled)
- `POST /transaction/payhere-cancel/:subId[?already_cancelled=true]` - Stop PayHere billing a switched or duplicate plan whose automatic cancel failed: asks PayHere to cancel it again (502 if it refuses), or with `already_cancelled=true` records that someone cancelled it in the PayHere portal. Sets `payhere_cancelled_at` (internal, requires `x-admin-key`; 404 unless such a plan is still waiting)
- `GET /transaction/list?page=&limit=&include_pending=` - The member's history, purchases and sales together, newest first (`created_at DESC, id DESC`; paging is across both). Returns `{ transactions, total_count, total_pages, current_page, has_more }`. Each item has a `type` (authenticated):
  - `BUY`: the `transaction` row with its package columns (as before), plus `type: 'BUY'`
  - `SELL`: `{ type: 'SELL', created_at, sell_order }`, where `sell_order` is the same view the `/sell/orders` endpoints return. No transaction fields (`payhere_pay_id`, `status`, `satoshis_purchased`...). `QUOTED` and `EXPIRED` orders are left out (nothing was sold)
  - `PENDING_BUY` (only with `include_pending=true`, so builds that predate it never get one): `{ type: 'PENDING_BUY', created_at, buy_order }`, where `buy_order` is the `GET /buy/orders/:id` view (`status: 'AWAITING_PAYMENT'`). A ONE_TIME checkout that hasn't expired and has no `transaction` row yet, so a buy shows as soon as the member is back from PayHere instead of when its webhook lands (minutes, sometimes). Once a payment of it is recorded, that `BUY` row replaces it; once it expires it drops off. Recurring checkouts have no expiry and aren't listed
  - Cached per member (`dca:history:user:<id>:*`, 120s); cleared on payment webhooks, on a new one-time checkout, on sale confirm and on every sell status change. Clients should treat an item with no `type` as `BUY`
- `GET /transaction/bot-history?limit=&offset=` - The user's bot transfers (from the bot, paged by its count). Each row gets `purchase_settlement: true` when it is the transfer that settled one of the user's own SUCCESS payments (incoming, memo `... (Ref: <payment id>)`, amount = its `satoshis_purchased`; a successful transfer only once the payment is `settled`, and when `transaction.bot_payment_hash` is known (stored from `/send` or `/send/status` at settlement) only the row with that `payment_hash`, so a copied memo can't hide another transfer), so the app shows that purchase once. Each row also gets `sale_payment: true` + `sale_order_id` when it is the transfer that paid one of the user's sales (matched by `sell_order.bot_payment_hash`, the collect transfer's `payment_hash` stored when it was paid; older sales by sats + the collect memo, bare or as the bot wraps it), so the app shows that sale once, with the transfer's memo. `counterparty_username` / `counterparty_avatar_seed` are the other party's Bitcoin Deepa @username and avatar seed (null if none)
- `GET /transaction/dca-summary` - Get DCA performance summary with total satoshis and average price (authenticated). Wallet: `total_balance` is the whole bot wallet, **savings pots included**; `spendable_balance` (what can be sold/sent), `pot_balance` and `pots` (`[{ name, balance }]`) come from the bot's `/api/v1/userbalance` (`available_balance`, `pot_balance`, `pots`). Pot sats stay in the wallet but can't move until the member withdraws them from the pot in the bot. A bot without those fields counts everything as spendable. For the request's wallet (multi-wallet). Cached 10 s per member and wallet (`DCA_SUMMARY_TTL_SECONDS`), so a refresh shows bot-side balance and pot changes within seconds; payments, sales and sends also clear it. `total_lkr` prices `total_balance` with our own `getBtcLkrRate()` (`lkrValueOfSats`, rounded down to cents, like a sale's gross), not the bot's `balance_lkr` (another BTC/USD source × the bank USD selling rate), which is only the fallback while our price is down. Either way it is a plain 2-dp string (`"29941.42"`, no thousands separators; the bot's `"30,342.75"` is normalised), and `total_lkr_source` (`ours` | `bot`) says which price it used

## Development Guidelines

### Authentication Patterns
```typescript
// Protect endpoints with conditional auth
@UseGuards(ConditionalAuthGuard)
@Get('protected-endpoint')
async protectedEndpoint(@CurrentUser() user: JwtPayload) {
  // user.id is the member id (account ID), not the Telegram ID
  // When ENABLE_AUTH=false, mock user is provided
}

// Require KYC verification for sensitive operations
@UseGuards(ConditionalAuthGuard, KycVerifiedGuard)
@Post('kyc-required-endpoint')
async kycRequiredEndpoint(@CurrentUser() user: JwtPayload) {
  // KycVerifiedGuard always checks where it is applied (handler or class):
  // 403 with a status-specific message unless KYC is APPROVED. There is no
  // opt-in decorator (#128). Add new KYC-only routes to
  // test/kyc-required-routes.e2e-spec.ts
}
```

### Database Operations
```typescript
// Inject KnexService for database operations
constructor(private readonly knexService: KnexService) {}

// Use transactions for complex operations
const trx = await this.knexService.knex.transaction();
try {
  // Multiple operations
  await trx.commit();
} catch (error) {
  await trx.rollback();
}
```

### PayHere Integration
- Always validate webhook signatures using MD5
- Handle subscription status updates properly
- Use OAuth tokens for API operations
- Test with sandbox environment first

### KYC Integration (Didit)
- KYC verification is required before creating new subscriptions
- Webhook signatures (`X-Signature` + `X-Timestamp`) are always verified when `DIDIT_WEBHOOK_SECRET` is set (missing/stale = 401); in production the secret is required
- Handle various verification statuses: pending, verified, rejected, expired
- Store Didit session IDs for tracking verification progress
- On approval, store the name on the ID in `user.kyc_full_name` (webhook `decision.id_verifications[0]`, else `GET /v3/session/{id}/decision/`); it is cleared when KYC is no longer approved. Members approved before this: `bun run backfill:kyc-names` (dry run; `--execute` writes)
- Use ID verification + liveness detection as minimum requirements

### Error Handling
- Return appropriate HTTP status codes
- Log PayHere webhook failures for debugging
- Handle Telegram auth validation errors gracefully

## Common Development Tasks

### Adding New Authenticated Endpoints
1. Import `ConditionalAuthGuard` and `@CurrentUser` decorator
2. Apply `@UseGuards(ConditionalAuthGuard)` to controller method
3. Use `@CurrentUser() user: JwtPayload` parameter for user context
4. Type every `@Body()` with a class DTO using class-validator decorators (not an interface) - the global `ValidationPipe` (`whitelist`, `transform`) only validates classes and strips unknown fields

### Shared helpers (use these instead of re-writing the pattern)
- Logging: `private readonly logger = new Logger(MyService.name)`. `DatabaseSystemLogger` (set via `app.useLogger`) already writes log/warn/error to the `log` table; `debug`/`verbose` stay console-only. Don't inject `DatabaseLoggerService` in features.
- Development logging (`src/common/dev-logging.ts`, `NODE_ENV=development` only): every call through the default axios instance or global `fetch` (CeyPay, BitcoinDeepa bot, PayHere, Ceylon Cash, CoinMarketCap, Telegram, Didit) is logged with its request and response under context `ExternalAPI` (2xx INFO, 4xx WARN, 5xx/no response ERROR). Headers are never logged; secret-looking keys, query params and Telegram's bot token are redacted; bodies are cut at 4,000 chars; these lines skip the DB `log` table. On Railway the logger writes JSON lines (`level` info/debug/warn/error, all on stdout) so the log view shows badges and filters (`@level:error`, `@context:SettlementService`, `@api:CeyPay`, `@status:500`). `LOG_FORMAT=json|pretty` overrides. Use axios's default instance or `fetch` for new external calls so they're covered.
- Errors: `errorMessage(error)` from `src/common/error-message.ts`.
- Every external call has a timeout (axios `timeout`, or `signal: AbortSignal.timeout(...)` on `fetch`; Node's fetch otherwise waits up to 300 s and holds the request or cron tick). Didit 10 s and Telegram 5 s live in `src/common/http-timeout.ts`, with `isTimeoutError` (#99).
- Caching: `redisService.getOrSet(key, ttlSeconds, loader)` (null results aren't cached).
- Telegram ops log: `telegramLoggerService.trackAction(action, user, fn)` posts the action, runs `fn`, and reacts on success. Each log names the member without ever mentioning anyone (no `@`): `Telegram:` links `https://t.me/<tg_username>` (a plain link, no notification; link previews off; `unknown` while it is null), `App user:` is the Bitcoin Deepa username as code, plus `#UID<id>` (`uidTag`: a UUID without its hyphens, since Telegram hashtags end at `-`; a numeric id as it is). Each routine log is short: an icon + bold action line (💳 new payment, ⚡ settlement attempt, 📅 subscription, 🛒 checkout link, 💸 sell, 🏦 bank account, 🪪 KYC/profile; never the alert icons), the details (`#TRX`/`#SUB` ids, `lkr()` amounts, formatted sats), the user last. Pass the icon in `trackAction`'s action. Only actions that change something are logged, not read-only page loads (`/subscription/current`, `/transaction/list`, `/transaction/dca-summary`).
- Alerts (`telegramLoggerService.logAlert(source, text, { level, title, fields, richHtml })`) go to `ALERT_TOPIC_ID` as a rich message (`sendRichMessage`, `rich_message.html`): an `<h3>` heading `<icon> <source>: <title>`, then `richHtml` or `text` as `<p>` paragraphs, then `fields` (`[label, value, 'code'?]`) as a compact table. The icon is the level: 🚨 urgent (money at risk), 🛑 stopped (a human must fix something), 🔑 config (every payout affected), ⏳ waiting (no fault), 🔔 reminder, ⚠️ default. Keep `text` to a sentence or two and put ids/amounts in `fields` (the member as `userField(userId)`, which shows the same `Telegram:` · `App user:` · `#UID<id>` label as routine logs; sats formatted). Settlement alerts use `paymentFields()`; the app log (`this.logger`) keeps the full one-line text. If Telegram refuses it for anything but a rate limit, the plain HTML `sendMessage` goes instead, and that alert stays plain if it is queued. After a 404 for the method alerts are plain for good; after 3 rich refusals in a row, for an hour. Escape every dynamic part of `richHtml` with `escapeHtml`; table cells take inline formatting only. Routine logs stay plain `sendMessage` (they are edited and reacted to).
- Users: `userService.getUserOrThrow(id)` throws 404.
- DB connection and pool settings live only in `knexfile.ts`: `dbConnection()` (`DATABASE_URL` or `PG_*`, same settings either way: keep-alive, `DB_SSL` (also read by the DB MCP pool via `dbSsl()`), and for the app's pools `forApp` adds `statement_timeout` 60 s / `idle_in_transaction_session_timeout` 5 min, env `DB_STATEMENT_TIMEOUT_MS` / `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`) and `dbPool()` (`DB_POOL_MAX`, default 15 per process). Knex and the Better Auth pool use `forApp`; migrations, seeds and the knex CLI get no timeouts, so a slow migration isn't cut off. Keep replicas × (`DB_POOL_MAX` + 6) under Postgres' `max_connections`.

### Configuration
- `ConfigModule.forRoot({ isGlobal: true, validate })` loads `.env` and validates it at startup (`src/config/env.validation.ts`). Add new env vars there; the app refuses to boot on missing/invalid values. Every variable the code reads belongs there (optional ones too, so a malformed value fails at boot); guard optional ones with `ValidateIf(whenSet(...))`, since `.env.template` ships empty values and `@IsOptional` doesn't skip `''`.
- Production additionally requires `TELEGRAM_BOT_TOKEN`, `PAYHERE_MERCHANT_ID`, `PAYHERE_MERCHANT_SECRET`, `PAYHERE_RETURN_URL`/`PAYHERE_CANCEL_URL` (`PAYHERE_NOTIFY_URL` defaults to `BASE_URL/transaction/payhere-webhook`), `ADMIN_API_KEY` (>= 16 chars), `LOG_GROUP_ID`, `DATABASE_URL` or `PG_HOST`, `REDIS_URL` or `REDIS_HOST`, `DIDIT_API_KEY`/`DIDIT_WORKFLOW_ID`, `DIDIT_WEBHOOK_SECRET`, the CeyPay API (`CEYPAY_API_URL`, `CEYPAY_API_KEY_ID`, `CEYPAY_API_SECRET`, it prices every buy), and with `SELL_ENABLED=true` the CeyPay webhook key + R2.
- `app.enableShutdownHooks()` is on, so `onModuleDestroy` (DB pool, Redis) runs on SIGTERM.

### Database Migrations
1. Create migration file: `bun run migration:make migration_name` (not `npx knex migrate:make`: until the calendar passes the newest file, which is dated ahead, it would name it before migrations already applied)
2. Implement `up()` and `down()` methods
3. Run migration: `bun run migrate`
4. Create corresponding seed file if needed
- **Order (#84):** a new migration's name must sort after every existing one, and an applied migration is never renamed or deleted. knex runs every unrecorded migration wherever it sorts: an existing database applies a new one last, a fresh one (CI, `db:reset`) in name order, so an early-sorting name builds a different schema. `migration:make` names it now (UTC) or newest + 1 s; CI's `migrations:check-order` checks each PR against its base and each push to `dev`/`main` against the commit before it (two PRs merged in the wrong order), and startup logs any pending migration that sorts before an applied one (`src/utils/migration-order.ts`). If a PR's migration is flagged after another merged first, rename it to the suggested prefix. Hotfix migrations: `migration:make` also counts `origin/dev`'s and `origin/main`'s migrations (fetch first), so one made on `main` sorts after `dev`'s newest; the check is given `main` as what production has applied (on a push to `main`, the commit before the push), and a back-merge bringing one that still sorts early only warns (it has run in production: never rename it)
- Every start applies pending migrations (`src/utils/run-migrations.ts`, before Nest boots), in every environment; `RUN_MIGRATIONS_ON_STARTUP=false` turns it off (e.g. a local `start:dev` against a shared database). Keep each migration compatible with the previous release: it keeps serving while the new one migrates, and a rollback starts an older build against the newer schema.
- `updated_at`: the `set_updated_at()` trigger keeps it current (only when the row actually changes) on `transaction`, `user`, `subscription`, `buy_order`, `package` and `user_bank_account`, so don't set it by hand there. Attach it to new tables with `updated_at` (`CREATE TRIGGER <table>_set_updated_at BEFORE UPDATE ON <table> FOR EACH ROW EXECUTE FUNCTION set_updated_at()`). **Not** `sell_order`: its `updated_at` is set by hand on status changes and payout attempts only, and the sell crons time stuck orders from it. Not the Better Auth tables (`admin_user`, `admin_session`, `admin_account`, `admin_verification`, `admin_jwks`, `admin_oauth_*`: the library sets its own); our `admin_role`, `admin_role_permission` and `admin_invite` have it
- The `analytics_readonly` role reads an allow-list only (`ANALYTICS_READONLY_TABLES` in `20261213000000_restrict_analytics_readonly.ts`: `package`, `subscription`, `transaction`, `buy_order`, `sell_order`, `exchange_rate_log`, the `user_public` view). New tables are **not** readable by it; grant one explicitly in its migration only if it holds no credentials or personal data (#90)
- Long or non-transactional (`transaction: false`) migrations: run them by hand with the CLI. Killed mid-run, they leave knex's lock set and the app won't start until `npx knex migrate:unlock`.

### PayHere Webhook Testing
1. Use ngrok or similar tool to expose local endpoint
2. Configure PayHere notify_url to point to `/transaction/payhere-webhook`
3. Monitor logs for webhook processing
4. Verify signature validation and transaction updates

### Transaction Status Management
- `SUCCESS`: Payment completed successfully
- `PENDING`: Payment initiated but not confirmed
- `CANCELLED`: Payment cancelled by user
- `FAILED`: Payment failed
- `CHARGEBACK`: Payment reversed

**Webhook rules (PayHere):**
- PayHere's md5sig (and the checkout hash) only cover merchant_id, order_id, amount, currency (and status_code). `custom_1`/`custom_2` are payer-editable and never trusted: `POST /subscription/payhere-link` stores a `buy_order` row (order_id → user, package), and the webhook creates subscriptions only from that row. Unknown order_ids are rejected with a Telegram alert. Each subscription is bound to its `payhere_order_id`.
- Status transitions: SUCCESS can only become CHARGEBACK, CHARGEBACK is final, nothing goes back to PENDING. Out-of-order notifications are ignored.
- A new subscription is `is_active = true` only if its first payment is SUCCESS; otherwise it is activated by its first SUCCESS.
- **Plan switch**: a first SUCCESS while another plan is active replaces that plan only when its order's `replaces_payhere_sub_id` is exactly that plan (same member): both flip in the webhook's transaction, then the old plan is cancelled at PayHere after commit (alert if PayHere refuses or fails: a human cancels it, or it keeps billing). Otherwise it's a duplicate checkout: left inactive and cancelled at PayHere. An abandoned/declined switch changes nothing. The old plan gets `ended_reason = 'SWITCHED'` and `replaced_by_payhere_sub_id`, a duplicate `'DUPLICATE'`; `payhere_cancelled_at` only once PayHere confirms. Until then the review reminder lists it; `POST /transaction/payhere-cancel/:subId` retries or records a manual cancel.
- `item_rec_status` -1/1 or `message_type` RECURRING_STOPPED/RECURRING_COMPLETE marks the subscription inactive.
- SUCCESS payments saved without BTC price data (price API down and no recent rate in `exchange_rate_log`) are backfilled by a cron every minute.
- **BitcoinDeepa bot API** (`src/modules/bitcoindeepa/`): every call is Ed25519-signed (`X-Wallet-ID`, `X-Timestamp`, `X-Nonce`, `X-Signature` over `BDB-SEND-ED25519-V1\nMETHOD\nPATH\nQUERY\nTS\nNONCE\nsha256hex(body)`; sign the exact bytes sent, new nonce per call). Env `BITCOINDEEPA_API_URL`, `BITCOINDEEPA_WALLET_ID`, `BITCOINDEEPA_PRIVATE_KEY_PEM`; `/send` timeout `BITCOINDEEPA_SEND_TIMEOUT` (95s). A 401/403 alerts at once (key/wallet/clock/IP).
- The transfer memo is the bot's idempotency key (unique per payment, same on every retry). It is stored in `transaction.transfer_memo` when the payment is created; rows without one (created by an earlier release) keep that release's memo, `<package> DCA plan (Ref: <id>)`, so a send it already made is still deduped. A timeout/5xx is an unknown outcome (`settlement_failure = 'UNKNOWN'`), and so is an earlier attempt with no recorded outcome: the next attempt first looks in the user's bot history for an incoming transfer ending in `(Ref: <payment id>)` with the payment's sats (`findSettlementTransfer`, either memo format), then resends with the same memo (the bot answers "already completed" if it went through). If that history can't be read for an attempt with no recorded outcome, nothing is sent and the attempt is given back.
- `/send` above the bot's approval threshold answers 202 awaiting approval: `transaction.bot_send_id` holds the bot's id and a 1-min cron polls `/send/status/{id}` (executed = settled; rejected/expired = retries stop + alert). `transaction.settlement_failure` records why the last send failed, from the bot's refusal message (`classifyRejection`; the bot has no error codes yet): `LOW_BALANCE` waits for a deposit (below); `APPROVAL_DELIVERY` (the bot couldn't DM the approval request) and `BUSY` (memo already processing) retry on a slower 4^n-minute backoff, and after `BUSY` the next attempt checks the bot history first, like `UNKNOWN`; `OVER_LIMIT` (only "Amount cannot exceed", the per-transfer max) and `NO_WALLET` stop at once (`retry_count` = max, in the same write as the reason) with an alert, unless the row changed during the send, since retrying can't help; anything else is `REJECTED`. Lists and hints live in `settlement/settlement-failure.ts`; alerts and the reminder show the hint (`describeFailure`).
- `POST /transaction/reset-retry-counts` is the bot's callback when the DCA wallet receives sats (empty body). Requires `X-Callback-Secret` when `BITCOINDEEPA_CALLBACK_SECRET` is set (the bot doesn't send one yet). Only `LOW_BALANCE` payments not attempted in the last 2 min: it skips the backoff and allows at most one more attempt (never gives attempts back), throttled to once per 30s (Redis, plus a per-instance fallback).
- Giving a payment its attempts back (`reset-retry-count`, the dashboard's Retry) resets `retry_count` to 0 only when the last attempt recorded an outcome; with none recorded (`settlement_failure` NULL) it restarts at 1, so `mayHaveGoneThrough` still makes the next attempt check the bot history first and not send blind (`freshAttempts`)
- Settlement races: the claim also requires `bot_send_id IS NULL` and `hold_reason IS NULL`, and clears `settlement_failure` while the attempt is in flight; post-send writes are guarded by `retry_count = <this attempt>`. A status 404 for an approval stops as `UNKNOWN`; an approval not final after 25h is reported once a day.
- Production requires `BITCOINDEEPA_API_URL`, `BITCOINDEEPA_WALLET_ID` and an Ed25519 `BITCOINDEEPA_PRIVATE_KEY_PEM` (env validation). `scripts/test-fund-transfer.sh` sends one signed transfer (`DRY_RUN=1` to only sign).
- **The webhook checks new payment_ids with PayHere before recording them** (`TransactionService.checkWithPayHere`, `PayHereService.findPayment`: Retrieval API by the signed `order_id` - a subscription's charges keep its checkout order_id - and, on the last try only, the Subscription Manager API by `subscription_id`). The md5sig doesn't cover `payment_id`, and a payer can point the unsigned `notify_url` at their own server, so a genuine signed notification can be re-posted with invented `payment_id`s. In order:
  - A status change of a payment we already recorded (a chargeback, a resent SUCCESS): no lookup.
  - A notification our own records refuse anyway (`matchesOurCheckout`: unknown order, wrong kind, a one-time order's amount/currency, a subscription bound to another order): no lookup, refused as before. Only checkouts we created reach PayHere's API.
  - More than `PAYHERE_LOOKUPS_PER_ORDER_PER_HOUR` (10) lookups for one `order_id` (Redis `dca:payhere:lookups:<order>`): 429 without calling PayHere, nothing stored. Replays must not use up the API quota settlement depends on.
  - SUCCESS listed for another amount, or still not `RECEIVED` after the retries (1.5 s, 3 s): 400, nothing stored.
  - SUCCESS **not listed yet** after the retries, or the lookup failing: recorded anyway (PayHere's list can lag, and refusing would lose a real payment). Settlement pays it only once PayHere lists it, so a replay is never paid - it stays an unsettled SUCCESS row until someone removes it.
  - Another status for a payment_id we don't have, not listed: ignored (200, nothing stored).
  - Refusal alerts are throttled per `order_id` per hour (`alertRefusedNotification`, Redis `dca:payhere:refused:<order>`): sent at the 1st, 10th, 100th... with the count.
- **Settlement also only pays payment_ids PayHere itself lists as `RECEIVED`** (`isConfirmedByPayHere`), with the recorded amount. The webhook's md5sig doesn't cover `payment_id`, and a payer can point the unsigned `notify_url` at their own server, so a genuine signed notification can be replayed with invented `payment_id`s: this lookup is what stops those being paid. One-time buys: Retrieval API by `order_id`. Subscription charges: Subscription Manager API by subscription, then, if it isn't listed there, the Retrieval API by the subscription's `payhere_order_id` (the Subscription Manager list has come back empty in live). Not listed: deferred with backoff (PayHere can lag), then an alert after the last attempt. A lookup error (outage, 401/403) gives the attempt back and payouts wait; 401/403 alerts at once, other failures after 30 min, at most hourly. Never remove this check to keep payouts flowing during a PayHere problem.
- Settlement re-reads the payment after the PayHere lookup and sends nothing if it is no longer an unheld, unsettled SUCCESS (a chargeback that arrived after the claim); if an earlier send had no answer it still looks for the memo, and alerts if it can't tell. A chargeback arriving during the transfer itself can't be stopped: `markSettled` marks the payment settled and a second alert says the sats were sent.
- **Reminder** (`settlement/review-reminder.service.ts`, every 3 h, once across instances): alerts are sent once and best effort, so this repeats what still waits for a human - sales in `NEEDS_REVIEW` (until their status changes), held one-time buys and SUCCESS payments whose settlement used all attempts (both for 7 days), and switched or duplicate plans PayHere hasn't confirmed it stopped billing (until `payhere_cancelled_at` is set). Items newer than 30 min are left out. The queries live in `settlement/review-queues.ts` (shared with the dashboard's review page, which lists them without the age window), and the reminder links to that page (`ADMIN_DASHBOARD_URL` or the first `ADMIN_APP_URL` + `/settlement-reviews`). The rich version shows each group as a heading, its hint and a `<table bordered striped compact>`; the plain text fallback keeps one line per item.
- Money math uses bignumber.js through `src/common/money.ts`, never floats: `toMoney` (a DB decimal string, number or BigNumber in; never `Number()`/`parseFloat` on an amount), `lkr`/`usdt`/`sats` (round at 2/8/0 dp, the rounding mode is always named), `basisPointsOf`, `sameAmount` (compare amounts, never `===` on converted floats), `satoshisFor` (sats for an amount, rounded down), `parseAmount` (PayHere's amount string, as a decimal string). Postgres `decimal`/`bigint` and `SUM()` results arrive from `pg` as strings: pass them straight to `toMoney`. Convert to a JS number only at an API response (`toApiNumber`/`toApiNumberOrNull`, for whole sats and 2-dp LKR, which a double holds exactly) and say so in a comment.

### Fee System

The platform implements a dual-fee system with separate payment processor and platform fees using basis points:

**Configuration:**
- Fees are configured via environment variables (each in basis points)
- `PAYHERE_FEE_BASIS_POINTS`: Fee charged by the payment processor (PayHere)
- `BITCOINDEEPA_FEE_BASIS_POINTS`: Platform fee charged by BitcoinDeepa
- 1 basis point (bp) = 0.01%
- Default: 100 basis points = 1% for each fee
- Examples: 250 bps = 2.5%, 500 bps = 5%

**Payment Processors:**
- `PAYHERE`: Default payment processor (Sri Lankan payment gateway)
- `CEYPAY`: enum value on `subscription` only - not used for buying. CeyPay is used for the sell flow's LKR payouts (see Sell Module)

**Fee Calculation:**
```typescript
payment_processor_fee = gross_amount × (payment_processor_fee_bps ÷ 10000)
bitcoindeepa_fee = gross_amount × (bitcoindeepa_fee_bps ÷ 10000)
total_fees = payment_processor_fee + bitcoindeepa_fee
net_amount = gross_amount - total_fees
satoshis_purchased = (net_amount ÷ btc_price) × 100,000,000
```

**Transaction Fee Fields:**
- `payment_processor`: Enum indicating which processor (PAYHERE or CEYPAY)
- `gross_amount`: Original package amount from payment processor
- `payment_processor_fee_basis_points`: Payment processor fee % at transaction time
- `payment_processor_fee_amount`: Calculated payment processor fee in LKR
- `bitcoindeepa_fee_basis_points`: Platform fee % at transaction time
- `bitcoindeepa_fee_amount`: Calculated platform fee in LKR
- `net_amount`: Amount after all fees (used for Bitcoin purchase)
- `satoshis_purchased`: Calculated using net_amount only

**Example:**
- Package amount: 1000 LKR
- Payment processor fee (100 bps = 1%): 10 LKR
- BitcoinDeepa fee (100 bps = 1%): 10 LKR
- Total fees: 20 LKR
- Net amount: 980 LKR
- Bitcoin purchased: 980 LKR worth of satoshis


## File Organization

```
src/
├── main.ts                 # Application entry point
├── app.module.ts          # Root module
├── modules/
│   ├── auth/              # Authentication & guards
│   ├── user/              # User management
│   ├── package/           # Subscription packages
│   ├── subscription/      # Subscription logic
│   ├── transaction/       # Payment processing
│   ├── payhere/          # PayHere integration
│   ├── bank-account/     # Payout bank accounts + admin verification
│   ├── sell/             # Sell sats for LKR (quotes, CeyPay payouts, refunds)
│   ├── ceypay/           # CeyPay aggregator off-ramp client
│   ├── storage/          # Cloudflare R2 (presigned URLs)
│   ├── admin/            # Admin dashboard API: auth/, analytics/, transactions/, members/, bank-reviews/, admins/, audit-log/
│   ├── audit/            # Audit trail (audit_log): admin requests, sign-ins, MCP calls
│   ├── mcp/              # Read-only DB MCP for admins (OAuth via admin login)
│   └── knex/             # Database connection
├── migrations/           # Database schema migrations
└── seeds/               # Initial data seeding
```

## Key Interfaces & Types

```typescript
// Authentication
interface JwtPayload {
  id: string; // member id (account ID; a Telegram ID on rows not re-keyed yet)
  username?: string;
}

// PayHere Integration
interface PayHereNotificationParams {
  merchant_id: string;
  order_id: string;
  payhere_amount: string;
  payhere_currency: string;
  status_code: string;
  md5sig: string;
}

// Transaction Status
enum Status {
  SUCCESS = 'SUCCESS',
  PENDING = 'PENDING',
  CANCELLED = 'CANCELLED',
  FAILED = 'FAILED',
  CHARGEBACK = 'CHARGEBACK'
}
```

## Development Notes

- When `ENABLE_AUTH=false`, all protected endpoints use mock user data (development only; env validation refuses it in production)
- PayHere webhooks must be publicly accessible (no authentication)
- Telegram InitData validation requires proper HMAC-SHA256 verification; the Mini App login takes initData at most 15 minutes old (legacy `/auth/telegram`: 1 hour)
- Production environments always enforce authentication regardless of ENABLE_AUTH setting
- Database uses UUID for packages; `user.id` is a string holding the member's account ID (UUID; a Telegram ID on rows not re-keyed yet)
- All timestamps use PostgreSQL's automatic timestamp handling