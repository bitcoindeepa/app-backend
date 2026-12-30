# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

To release: add the version's section below, bump `version` in `package.json`, and merge to `main`. The `release` workflow then tags the merge commit `vX.Y.Z` and publishes the GitHub release with that section as its notes (it fails, and tags nothing, if the section is missing).

## [Unreleased]

## [3.1.0] - 2026-12-30

### New

- **Receive with a Lightning invoice** into the request's wallet: `POST /p2p/invoice/create { amount, memo? }` returns `{ payment_hash, invoice, amount, memo, expires_at }` for a QR code, and `GET /p2p/invoice/:paymentHash` says `pending`, `paid` or `expired` (the app polls it while the QR is shown; `paid` refreshes the wallet's `dca-summary`). No passkey approval, since nothing leaves the wallet; the Mini App can receive into the member's web wallet. Same bot key and signing as every `/p2p` call, no new env (#239)

### Upgrading

- Needs the bot's release with `/api/v1/p2p/invoice/*` (bot #253). Until it is live, these routes answer 503 `receive_unavailable`; nothing else changes, so the order doesn't matter. No migration.

## [3.0.0] - 2026-12-30

Members' accounts move to CeyPass (the shared Ceylon Cash account): sign-in, identity verification and payout banks. A major version because the web's Log In with Telegram and some endpoints are gone, and because it can't be rolled back once it has new members. **Read Upgrading before deploying: the bot's release has to be live first.**

### New

- **Sign in with CeyPass** on the web, and connecting it from the Mini App (in Telegram's webview or the phone's browser). Mini App members CeyPass already knows are linked at launch. With `CEYPASS_CLIENT_ID` and `CEYPASS_API_KEY` set, a Mini App member without a CeyPass must connect one (403 `ceypass_required`); cancelling a plan and seeing their money stay open (#184, #197, #199, #204, #207, #220, #221, #230)
- **Identity verification, contact details and payout banks come from CeyPass**, read when needed instead of copied. Members' approved Didit KYC and verified bank accounts are pushed to CeyPass when they connect (`bun run ceypass:push-imports` for members already connected). Missing contact details are asked for at checkout (`PUT /user/checkout-details`) (#200, #201, #205, #206, #208, #209, #227)
- **CeyPass account events**: a member who stopped sharing is asked to connect again, a suspended account is on hold, and removing a Telegram account on CeyPass asks its Mini App to connect again (#211, #212, #213, #219, #223, #224)
- **Members without Telegram, and one ID per member**: `user.id` is the member's account ID. `bun run rekey:members` moves existing Telegram members to it (#183, #203, #204)
- **Several wallets per member**, picked per tab on the web (`X-Wallet-Id`); linked Telegram accounts are offered as wallets, never added by themselves (#214, #215, #217, #218)
- **Pay a Lightning invoice** from the member's wallet: `POST /p2p/invoice/decode` and `POST /p2p/invoice/pay`, with a passkey approval each on the web (#232)
- **Payments from the CeyPass wallet**: the browser sign-in can ask for `wallet.transfer`. Off unless `CEYPASS_WALLET_PAYMENTS=true` (#231)
- **A member is told about a web sign-in from a new browser** (#226)
- **Admin roles and permissions** (`/admin/iam/*`): read/write per dashboard feature; existing admins become Super Admin. **Invites and password reset by email** through Resend (#181, #182)
- **Admin dashboard**: wallet liquidity and top-up plan (`GET /admin/liquidity`), CeyPass status on members, a member's wallets and bank accounts, refunds awaiting approval in the bot, usernames in lists (#188, #194, #196, #228, #229)
- **Public `GET /price`** (the app's BTC/LKR price, for the website) and **`GET /stats/members`** (member count from the bot) (#193, #210)
- **Two wallets, kept apart**: a member with a Telegram wallet and a web wallet keeps both, uses either for everything on the web (in the Mini App the web wallet can be seen, bought into and moved into, and is spent from on the web) and moves sats between them with `POST /wallets/move`. Wallets are never merged any more. When CeyPass says two members are one person they become one member with every wallet of both, balances and payment records included (two members who both have a KYC, bank accounts or sales, or an active plan each, still need support). The linked Telegram accounts offered on the web (`GET /wallets/telegram-offers`) still include only members holding nothing: one with sats or payments joins when its own Mini App opens or connects CeyPass. Migration `20261230045146` gives wallets stranded on a retired member to the member they became
- **Push notifications for the web/PWA app, like CeyFi's**: members who turn them on get a notification when the sats of a buy or a DCA payment reach their wallet, when a sale is paid out or refunded, on a new identity verification result and when a payout bank account is verified or rejected (both from CeyPass's `kyc.updated` / `bank_account.updated` webhooks, and from Didit and our own bank review while those run). Every event is also kept in the member's inbox (`GET /notifications`, `POST /notifications/read`). Devices register with `GET /push/key` and `POST`/`PATCH /push`, `POST /push/remove`, `POST /push/test` sends a sample. Web Push is done on `node:crypto` (RFC 8291 + VAPID, no new dependency). A device only gets pushes while the session that registered it is live, so logging out (or out of all devices) stops them. Off until `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` are set (`bun run push:vapid-keys`). New tables `push_subscription` and `notification` (migration `20261221160323`). Telegram DMs are unchanged
- **Sells in the admin dashboard**: `GET /admin/sells` lists every sell order (filter by status and Sri Lanka day, search by order id, member id or name) with the LKR breakdown, rate, collect state, failure reason and the payout bank (name and last 4 digits only). `GET /admin/analytics/summary` gains `sells`, `GET /admin/analytics/daily` gains `soldLkr` and `sales`, and two new endpoints feed the dashboard widgets: `GET /admin/analytics/breakdowns` (KYC funnel, active plans, sell orders by status) and `GET /admin/analytics/price` (live BTC/LKR and both sides' fees). The dashboard's Sells page and its sells, price and plan widgets need these. Already live on `main` as a hotfix (#190)
- **Buyers vs price for the admin dashboard**: `GET /admin/analytics/buyers-vs-price?period=dip|24h|7d|30d|3m|1y|all&oneTimeOnly=` returns the BTC/LKR line from `exchange_rate_log` with each member's settled buys over it (grouped per member per time bucket, so long periods stay bounded), a top-buyers list and totals. Admin session only; only the handle, avatar seed and amounts leave the database. Cached 20 s in Redis. `dip` starts at the highest price of the last 7 days. Already live on `main` (#187)
- **Fee revenue, member profit and an all-time range for the admin dashboard**: `GET /admin/analytics/summary` gains `payments.bitcoindeepaFeesLkrLast30Days` and `sells.feesLkrLast30Days`, so the dashboard can show fee revenue from both buys and sales. `GET /admin/members` gains `soldSatoshis` and `receivedLkr` (completed sales), so the member sheet can show profit at the live price. `GET /admin/analytics/daily` and `/breakdowns` accept `days=all`, which starts on the day of the first member, payment or sale (#198)

### Changed

- **`GET /user/me` returns the member's CeyPass email**, read live like their name. While CeyPass can't be read the email is null, never an old copy of ours (#237)
- **Ops logs and alerts name members the same way everywhere**: `Telegram:` (their Telegram username, linked, no `@`), `App user:` (their Bitcoin Deepa @username) and `#UID<id>`. Alerts carry the member as a field (`userField(userId)`), the 3-hourly reminder uses the same label. A member with no stored Telegram username is looked up once with the bot's `getChat` and stored in `user.tg_username` (failures are retried after a while, not on every log). Where the ops log isn't configured (`TELEGRAM_BOT_TOKEN` or `LOG_GROUP_ID` unset, e.g. local dev and tests) only our DB is read: no `getChat` calls and nothing stored (#174)

### Removed

- **Log In with Telegram on the web**: the browser signs in with CeyPass or a passkey. `GET /auth/telegram/start` and `/callback` only redirect to the app with `login_error=telegram_web_login_removed`. The Mini App login is unchanged (#204)
- `GET`/`POST /admin/admins`, replaced by `/admin/iam/users` and invites (#181, #182)
- `GET /user/exists/:telegramId`, which told anyone whether a Telegram ID had signed up (#234)
- `POST /user` answers 410, identity verification only starts on CeyPass, and a member with a CeyPass can't upload a bank statement to us any more (409 `ceypass_bank_required`) (#208)

### Security

- **The bot's deposit callback always needs its secret in production** (`BITCOINDEEPA_CALLBACK_SECRET`), plan checkouts have an hourly limit like one-time buys, and bank review alerts no longer carry names (#234)
- Members' bank and ID details are masked in the development logs (#235)
- **Support disconnecting a taken-over CeyPass now holds**: the member's next Mini App launch used to link the same CeyPass again by itself, and other Telegram accounts that came in through it stayed on the account. They are removed now, and the link only comes back when the member connects it themselves (table `ceypass_removed_link`)
- **A Mini App's CeyPass connect link asks first anywhere but in the webview that asked for it**: opened by somebody else, it could connect their CeyPass to the sender's account. Opened in the phone's browser (`in_browser`), it first shows whose Telegram account it connects to and waits for Continue
- **A sign-in under way while support disconnects a CeyPass is refused**; it could get a session, or its wallet back, right after everything was ended
- **Support's `admin-disconnect` asks which sign-in is really the member's when they joined on the web** (`?keep=telegram` or `?keep=ceypass`): their Telegram came in through CeyPass too, so a taken-over CeyPass could have put it there. New `POST /auth/ceypass/admin-allow-telegram/:telegramId` lets an owner's second Telegram account back in
- **A second Telegram account of a member never links its own CeyPass to them** (at launch or with Connect CeyPass, also when the member's own CeyPass account is gone), and no longer gets a legacy 7-day token
- **The web wallet is spent from on the web only** (400 `web_only` for a send, move out or sale from it in the Mini App, also paying or confirming a sale quoted on the web; another Telegram account's sale is 404 there), and is shown in the Mini App only for the member's own Telegram account: the Mini App has no passkey approval, and a Telegram account that came in through CeyPass may be a taken-over CeyPass's
- **A Telegram wallet only the bot has is added from the web only when it is empty**: one holding sats (or that the bot didn't answer about) is listed in `open_in_telegram` and added at its own Mini App launch
- **A paid buy not delivered yet goes to the member's own wallet** when support takes the Telegram account it was for off them, and settlement checks the wallet again right before it sends
- **An old (legacy) token of a member folded into another is refused**, also one whose member id is their Telegram ID

### Fixed

- **CeyPay accepts the ID result of a member whose Didit session was approved by a reviewer**. Already live on `main` as a hotfix (#192)
- **The process no longer runs out of memory when the log table can't be written**: a failed log write was itself logged to that table, without end. It happened at every shutdown (the pool closes first), so a redeploy ended in a crash after about 25 s instead of a clean stop
- **A support reset no longer locks the owner's Mini App**: what CeyPass said about a Telegram account (`member_wallet.ceypass_telegram`) is cleared with the link it was about
- **A bot transfer whose approval the bot says `failed` stops and alerts** (settlements and sale refunds); it was polled forever
- **A new CeyPass account gets the member's KYC and bank accounts too**: what we recorded about handing them over (`ceypass_kyc_import`, `ceypass_import`) is cleared when the link changes, and a push stops once support takes the link off
- **Removing a second Telegram account on CeyPass is noticed even before its first launch here**: a wallet added because CeyPass named its Telegram account starts as `linked`
- **Payments can't land on a member being folded into another**, and the Mini App never shows the web wallet as the Telegram one while the bot is down
- **KYC start says what's wrong when Bitcoin Deepa's KYC credit on CeyPass runs out**: CeyPass's 402 `insufficient_credit` is now 503 `kyc_paused` ("paused for a short while") instead of the vague `ceypass_unavailable`, and support gets a `config` alert at most hourly to top it up
- **Two identical CeyPass calls at the same moment no longer get one refused**: every signed request gets its own `x-timestamp`, since CeyPass accepts a signature once (409 `replayed_request`)
- **Failed renewals no longer trip a "PayHere webhook" alert**: PayHere sends `payment_id=0` when no charge was made (e.g. a renewal declined for low funds). We stored that as a payment, so after the first one every other plan's `payment_id=0` notification was refused as "payment_id belongs to a different subscription", and anything it said about the plan was rolled back. Now a `payment_id=0` notification is never recorded as a payment or looked up at PayHere: it only applies what it says about the plan (a stopped plan is still marked inactive, but its unsigned stop fields don't count as PayHere confirming it stopped billing, so a switched or duplicate plan stays on the review page until someone confirms), and the ops log shows "DCA charge FAILED (no payment)". A SUCCESS with `payment_id=0` is refused. The stray production row can be deleted (`delete from transaction where payhere_pay_id = '0'`) once this is deployed
- **The app refuses to boot in production without the variables it can't work without** (closes #88): `PAYHERE_RETURN_URL` and `PAYHERE_CANCEL_URL`, `ADMIN_API_KEY` (>= 16 chars, checked in every environment where it is set, so a shorter dev or staging key stops that boot too), `LOG_GROUP_ID`, `DATABASE_URL` or `PG_HOST`, `REDIS_URL` or `REDIS_HOST`, `DIDIT_API_KEY` and `DIDIT_WORKFLOW_ID`. Before, a missing PayHere URL put the text `undefined` in checkout links (with no `notify_url` a member pays and we are never told), and the others only showed up as closed admin endpoints, KYC 503s or alerts that went nowhere. `PAYHERE_NOTIFY_URL` now defaults to `BASE_URL/transaction/payhere-webhook`, and a checkout without its URLs answers 503 before storing the order. The rest the code reads (`LOG_TOPIC_ID`, `ALERT_TOPIC_ID`, `LOG_FORMAT`, `RUN_MIGRATIONS_ON_STARTUP`, `CORS_ORIGIN`, `COINMARKETCAP_API_KEY`, `DIDIT_REDIRECT_URL`, `MOCK_TG_ID`, `PG_PORT`) is validated when set. **Check that production has every one of these before deploying**
- **Database settings now apply when `DATABASE_URL` is set** (closes #89): knex was given the URL as a bare string, so in production the 60 s `statement_timeout` and TCP keep-alive never applied. One `dbConnection()` now builds the same settings from `DATABASE_URL` or `PG_*`, adds `idle_in_transaction_session_timeout` (5 min), and is shared by Knex and the Better Auth pool. Migrations, seeds and the knex CLI get no timeouts. The pool is smaller: `DB_POOL_MAX`, default 15 per process (was 50). `DB_SSL` (`disable` | `require` | `verify`) sets TLS; unset, `DATABASE_URL`'s `sslmode` decides, as before. New env (all optional): `DB_POOL_MAX`, `DB_STATEMENT_TIMEOUT_MS`, `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS`, `DB_SSL`
- **A sale's refund that needs approval in the bot is now followed automatically**: above the bot's approval threshold the order stays `REFUNDING` with the bot's send id (`sell_order.refund_send_id`, migration) and a 1-minute cron polls it: executed → `REFUNDED` and the member is told; rejected, expired or unknown to the bot → `NEEDS_REVIEW` with an alert; still waiting after 25 h → reported once a day. Before, it went straight to `NEEDS_REVIEW` and someone had to fix the order in the database after approving (closes #114)
- **Migrations can no longer be added out of order** (closes #84): migration names were dated up to 11 days ahead, so one made with `npx knex migrate:make` sorted before migrations already applied, running last in production but in name order on a fresh database. `bun run migration:make <name>` names a migration after the newest one; CI checks every PR against its base and every push to `dev`/`main` against the commit before it (new migrations must sort last; applied ones can't be renamed or deleted); startup logs any pending migration that sorts before an applied one. `migration:make` also looks at `origin/dev` and `origin/main`, so a hotfix migration made on `main` sorts after `dev`'s newest; migrations already on `main` only warn in the check, so the back-merge of a hotfix never asks to rename one that has run in production (#173)

### Upgrading

- **Deploy the bot's `dev` → `main` release first** (or together): this release names every new member by their account ID, which the bot now on `main` refuses, so their balance, sends and sales would fail
- **No rollback below 3.0.0** once it is live: an older build can't sign in members this release created
- **17 migrations** run on startup (`20261213000001` to `20261230112729`). `20261214000004` briefly locks the payment tables; if it can't get the locks in 5 s it rolls back and the previous release keeps serving
- **Now required in production** (it won't boot without them): `BITCOINDEEPA_CALLBACK_SECRET` (>= 16 chars, the same value as the bot's `dca.callback_secret`), `ADMIN_API_KEY` (>= 16 chars), `PAYHERE_RETURN_URL`, `PAYHERE_CANCEL_URL`, `LOG_GROUP_ID`, `DIDIT_API_KEY`, `DIDIT_WORKFLOW_ID`, `DATABASE_URL` or `PG_HOST`, `REDIS_URL` or `REDIS_HOST`, and `CEYPASS_WEBHOOK_SECRET` when `CEYPASS_API_KEY` is set
- **Set for CeyPass**: `CEYPASS_CLIENT_ID`, `CEYPASS_API_KEY`, `CEYPASS_WEBHOOK_SECRET`, `CEYPASS_DIDIT_APP_ID`. Without them the web has only passkey sign-in and new members can't verify. On CeyPass: register `BASE_URL/auth/ceypass/callback` and the webhook `BASE_URL/ceypass/webhook`, allow the `telegram` scope (it refuses web sign-ins otherwise) and turn on importing verifications
- Optional: `VAPID_PUBLIC_KEY`/`VAPID_PRIVATE_KEY` (push), `RESEND_API_KEY`/`EMAIL_FROM` (admin emails), `BITCOINDEEPA_TG_ID_DCA`/`BITCOINDEEPA_TG_ID_CEYLONCASH_MULTISIG` (liquidity), `BITCOINDEEPA_ANALYTICS_KEY_ID` (member count; analytics must be on in the bot), `CEYPASS_WALLET_PAYMENTS`, `DB_*`. `TELEGRAM_OIDC_CLIENT_SECRET`, `_REDIRECT_URI` and `_SCOPE` are no longer read
- Release the app and the admin dashboard together with this: the app has the CeyPass screens, the dashboard the move to `/admin/iam`
- Once the bot's release is live: `bun run rekey:members` (dry run), then `--execute`

## [2.3.0] - 2026-12-04

### New

- **Review page in the admin dashboard** (`/admin/settlement-reviews`): everything the 3-hourly "Waiting for review" reminder lists - payments whose settlement stopped, held one-time buys, sales in `NEEDS_REVIEW` and replaced plans PayHere may still bill - with the member and the reason, plus buttons for the fixes that needed `curl` and the admin key: **Retry** a stopped settlement, **Release** a held buy, **Mark refunded** for a held buy refunded in PayHere, **Cancel at PayHere** or record a manual cancel. Actions are audited and named in the alert (`by admin:<email>`). Retry only restarts a payment whose settlement stopped (not one held, retrying or waiting for approval in the bot), and keeps the "an earlier send may have gone through" signal so the next attempt still checks the bot history first. The page lists items at once and keeps old ones (the reminder waits 30 min and drops buys after 7 days), and the reminder now links to it. `pending-count` drives a sidebar badge. The `x-admin-key` endpoints stay. `GET /buy/orders/:id` returns `refunded` (#176)
- **Unpaid one-time checkouts show in history until their payment lands**: `GET /transaction/list?include_pending=true` also returns `PENDING_BUY` items (the `GET /buy/orders/:id` view) for unexpired checkouts with no payment recorded yet. Opt-in, so older app builds never get one. Already live on `main` as a hotfix (#186)

### Fixed

- **Sales pay out again**: the CeyPay off-ramp now sends the fields CeyPay requires (`floatCurrency: 'LKR'` from our LKR float, no `fxLockId`, and Travel Rule provenance), and members are registered at CeyPay with their originator record from the approved Didit decision. A member CeyPay registered before records were required is re-posted and the payout tried once more. `bun run backfill:ceypay-originators` posts records for existing members. Already live on `main` as a hotfix (#185)
- **`GET /health` no longer reports a healthy instance as down**: it dropped the 150 MB heap/RSS and disk checks (the process sits near that at idle) and is now a readiness check of the database and Redis only, each with a 3 s timeout. **Neither health route returns internals any more**: a dependency that is down shows `"message": "unavailable"` instead of its error text, and `GET /health/simple` (liveness, still what Railway checks) returns just `{ "status": "ok" }` (#169, closes #116)
- **Didit and Telegram calls time out** (10 s and 5 s) instead of waiting up to 300 s, so a stalled Telegram call can no longer hold up settlement or the sell crons. A Didit timeout answers 503 (#178, closes #99)
- **`KycVerifiedGuard` always checks KYC** wherever it is applied; it no longer depends on a separate `@RequireKyc()` decorator, which is removed. Every KYC-only route already had both, so nothing was exposed (#179, closes #128)

### Security

- **The `analytics_readonly` role reads an allow-list only** (`package`, `subscription`, `transaction`, `buy_order`, `sell_order`, `exchange_rate_log`, `user_public`). It had been able to read every table created since it was added, including sessions, login attempts, passkeys and bank accounts. `user_public` no longer shows `kyc_session_id` or `kyc_rejection_reason` (#177, closes #90)

### Upgrading

- 2 migrations run on startup, both safe while 2.2.0 is still serving:
  - `20261211000004_add_transaction_refunded_at`: nullable `refunded_at` / `refunded_by` on `transaction` (#176)
  - `20261213000000_restrict_analytics_readonly`: revokes the analytics role's grants and grants the allow-list (#177). After deploy, `SELECT table_name FROM information_schema.role_table_grants WHERE grantee = 'analytics_readonly';` should list only those seven
- No new env vars
- Deploy this backend before the admin dashboard release: its review page calls `/admin/settlement-reviews`

## [2.2.0] - 2026-11-29

### New

- **App icon on the API**: `GET /icon.png` and `/favicon.ico` serve the Bitcoin Deepa app icon, and the DB MCP names it in `serverInfo.icons` (with `title` and `websiteUrl`), for MCP clients that show a server's icon (#165)
- **Migrations run on every start, in every environment** (they did only in production): staging and dev databases pick up new migrations on deploy. `RUN_MIGRATIONS_ON_STARTUP=false` turns it off (#161)
- **Read-only DB MCP for admins** (`POST /mcp`, off unless `MCP_DB_ENABLED=true`), ported from CeyPay: add it in Claude as a custom connector and sign in with your admin dashboard account. The admin sign-in is now also an OAuth 2.1 server (`/api/admin-auth/oauth2/*`). Claude connects with just the URL: it identifies itself with its published Client ID Metadata Document on claude.ai, so there is no client ID to create or paste (`MCP_OAUTH_CLIENT_METADATA_ORIGINS`); other clients are created with `bun run mcp:client:create`, and there is no dynamic registration. Queries are parsed and checked, then run read-only as a dedicated Postgres login that can't read credentials; every call is in the audit trail. See `docs/mcp.md` (#161, #164)
- **Audit trail** (`audit_log`, `GET /admin/audit-log`), like CeyPay's: every admin dashboard request (reads and writes, refused ones too, secrets redacted), every sign-in (failed ones too), sign-out and OAuth consent, and every DB MCP call, with the admin, IP and user agent (#161)
- **Switch plans without cancelling first**: `POST /subscription/payhere-link { package_id, switch: true }` opens a checkout for another package while a plan is active. The old plan keeps running until the new plan's first payment succeeds; the webhook then makes the new plan active, retires the old one and cancels it at PayHere (alert if PayHere refuses). An abandoned or declined switch changes nothing. Without `switch`, a member with an active plan still gets 409. Migration: `buy_order.replaces_payhere_sub_id` (#160)
- **How each plan ended is recorded** on `subscription`: `ended_at`, `ended_reason` (switched, duplicate, cancelled by the member, stopped by PayHere), `replaced_by_payhere_sub_id` for a switch, and `payhere_cancelled_at` once PayHere confirms it no longer bills it. Switched or duplicate plans PayHere hasn't confirmed are repeated by the 3-hourly review reminder until `POST /transaction/payhere-cancel/:subId` (`x-admin-key`) cancels them again or records a manual cancel, or PayHere's own stopped notification arrives. Plans that ended before this release keep these empty (#160)
- **P2P sends carry their LKR value from when they were sent**: `POST /p2p/send` and `GET /p2p/transfers/:id` return `value_lkr`, the sats at our logged BTC/LKR rate nearest the send (within 5 minutes; `null` without one), so the app's Sent and payment screens show the value at the time. The bot's `amount_lkr` (today's price on the bot's feed) is no longer returned there. `GET /transaction/bot-history`, which the Activity list reads, still passes the bot's figure (#159)
- **The Lark KYC group gets a card when a member's KYC session goes to review** (`LARK_KYC_WEBHOOK_URL`, optional `LARK_KYC_WEBHOOK_SECRET` and `DIDIT_CONSOLE_PATH`). Already live on `main` as a hotfeat (#158)

### Fixed

- **`updated_at` now moves when a row changes** on `transaction`, `user`, `subscription`, `buy_order`, `package` and `user_bank_account`: a `set_updated_at()` trigger sets it (only when the row actually changed). Before, `transaction`, `user` and `buy_order` never updated it, so `/transaction/latest` returned the creation time. `sell_order` is left out on purpose: its sell timers count from `updated_at` (#148, closes #110)
- **Wallet total value is priced with our own BTC/LKR** (`GET /transaction/dca-summary` `total_lkr`), like buys, sells and the wallet's current value, instead of the bot's figure (about 1% higher: another BTC/USD source × the bank USD selling rate). The bot's figure is only a fallback while our price is down. `total_lkr` is always a plain 2-dp string (`"29941.42"`, no thousands separators), and the new `total_lkr_source` (`ours` | `bot`) says which price it used (#147)
- **Approving a bank account no longer locks the member while CeyPay answers** (up to ~20 s, during which their logins, payments and sell quotes waited), and **doesn't register the account at CeyPay twice** when an earlier approve's answer was lost: an account CeyPay already lists with the same bank, number and name is reused. A second approve, a reject or the member's remove during an approve gets 409. **Cancelling a subscription** no longer holds a database transaction while PayHere answers; if PayHere cancelled but our update fails, an alert asks a human to finish it (#150, closes #97)

## [2.1.0] - 2026-11-26

### New

- **Choose whether the web app asks for the passkey on open**: `GET /passkey` returns `lock_on_open`, and `PATCH /passkey/settings { lock_on_open }` changes it for all of the member's web sessions. Turning it off needs an unlocked session (403 `passkey_required`); turning it on doesn't. It is on by default and turns on again when a member adds their first passkey. Sends, sale payments, bank account and passkey changes still need a passkey whatever the setting (#156)
- OpenSSF Scorecard workflow (#145)

## [2.0.2] - 2026-11-25

### New

- **Passkeys for the web app** (Face ID, fingerprint or device PIN, `/passkey/*`). Every send (`POST /p2p/send`) and sale payment (`POST /sell/orders/:id/pay`) from the web needs a passkey approval for exactly that action, sent in `X-Passkey-Assertion`. A member can also lock the app: a locked web session can't add or remove bank accounts until it unlocks (12 h). Support can remove a member's passkeys with `POST /passkey/admin-reset/:userId`. The Mini App is never gated: Telegram's webview can't run passkeys for our domain (#153)
- **Sign in with a passkey on the web**: `POST /auth/passkey/options` then `POST /auth/passkey/login` start a web session that is already unlocked, without Telegram (30/min per IP). It doesn't renew the bot wallet link, which lasts a year from the last Telegram login (#155)
- **Savings pots**: the bot's balance now includes `pot_balance` and `pots`. Sell quotes only use spendable sats, and `dca-summary` returns `spendable_balance`, `pot_balance` and `pots`. A bot without these fields keeps the old behaviour (#149)
- Admins get a Telegram alert when a member's KYC attempt is declined (#80)
- Settlement handles each bot refusal by type: `APPROVAL_DELIVERY` and `BUSY` retry on a slower schedule, `OVER_LIMIT` and `NO_WALLET` stop for a human (#143)
- Telegram alerts are rich messages with a level icon, short title and field table; the review reminder is laid out as tables (#143)
- Alerts that need a human go to `ALERT_TOPIC_ID` (defaults to `LOG_TOPIC_ID`) (#75)
- Clearer errors from the PayHere API
- Hotfixes merged to `main` open a back-merge PR into `dev` automatically (#81)
- Bumping `version` in `package.json` on `main` tags and publishes the release automatically. A push that only adds a missing CHANGELOG section retries it, pending release runs are queued instead of replaced, and a manual run always publishes the tag it was given

### Changed

- **The backend runs on Node 22** (the Dockerfile was still on Node 18, which passkeys can't run on) (#154)
- All money arithmetic uses bignumber.js through `src/common/money.ts` (#74)
- `package.amount` stays a float in this release; every API response already converts it, so the switch to `decimal(18, 2)` ships in the next release (#79, #146)
- `dca-summary` is cached for 10 s instead of 5 min, so wallet and pot changes show on refresh (#151)
- Sales and purchases are linked to their bot transfers by payment hash (#71)
- Members are named in logs by Telegram link and app username, without mentions (#144)
- One-time buys show "Sats Purchase" on the PayHere checkout
- README updated; licensed under AGPL-3.0 (#72)

### Fixed

- **Possible double payout**: settlement no longer overwrites an unrecorded attempt's marker with `UNKNOWN`, either when PayHere hasn't confirmed the payment or when the payment was held or charged back during the attempt. That marker is what stops a blind resend while the bot history can't be read
- A passkey removed or replaced while an unlock, approval or passkey sign-in was being checked is refused, so it can no longer leave a session unlocked
- Telegram's plain-text alert fallback counts characters as Telegram does, and long field values (such as a bot error message) are cut, so the fallback is no longer cut early or refused for being too long
- `/transaction/latest` returns `package_amount` as a number whatever the column type

### Security

- The PayHere webhook checks new `payment_id`s with PayHere before recording them, and settlement only pays `payment_id`s PayHere lists as `RECEIVED` with the recorded amount, so replayed notifications with invented `payment_id`s are never paid (#77)

### Upgrading

- **Production moves from Node 18 to Node 22** with this release (#154)
- 4 migrations, applied on startup in production, all safe while 2.0.1 is still serving:
  - `20261205000000_package_amount_decimal`: now a no-op (kept because development databases already ran it)
  - `20261205000001_more_settlement_failure_reasons`: widens the `settlement_failure` CHECK, added `NOT VALID` so the table isn't scanned under lock (#143)
  - `20261206000000_create_user_passkey`: the `user_passkey` table and nullable passkey columns on `user_session` (#153)
  - `20261207000000_create_passkey_login_attempt`: the `passkey_login_attempt` table for passkey sign-in (#155)
- New optional env var `WEBAUTHN_RP_ID`: the domain passkeys are bound to (default `APP_URL`'s host). **Set it before the first passkey is registered**: changing it later orphans every passkey
- Deploy the backend before the frontend: the app reads the new `dca-summary` fields and the passkey routes

## [2.0.1] - 2026-11-20

### New

- **Manage admins from the dashboard**: `GET /admin/admins` lists admins and `POST /admin/admins` adds one (password at least 12 characters; 409 for a duplicate email) (#66)
- **Flat bank charge on sales**: each sale now deducts `SELL_BANK_CHARGE_LKR` (default Rs.30) after the fee. It is stored on the order as `bank_charge_lkr`, and `amount_lkr` is gross minus fee minus bank charge (#67)

### Upgrading

- 1 new migration: `20261130000000_add_sell_bank_charge`, applied on startup in production
- New optional env var `SELL_BANK_CHARGE_LKR` (0–1000, 2 decimal places; empty means 30, set `0` for no charge)

## [2.0.0] - 2026-11-20

The 2.0 release: selling sats for LKR, one-time buys, P2P sends, an admin dashboard API, server-side sessions with Telegram web login, a single BTC/LKR price everywhere, and a large round of payment and settlement hardening. 211 files changed since the previous `main`.

### Highlights

#### New

- **Sell sats for LKR** via CeyPay, paid to an admin-verified bank account. The user approves the debit through the bot's collect API; payouts, refunds and stuck orders are tracked by status, with retries and `NEEDS_REVIEW` alerts (#41, #47, #54)
- **One-time BTC buys** through a one-off PayHere checkout, with per-buy, daily and hourly limits, order expiry and holds for late or duplicate payments (#43)
- **P2P sends** between Bitcoin Deepa users, relayed to the bot (`/p2p/*`), and **Bitcoin Deepa @usernames** to resolve recipients (#54, #56, #60)
- **Server-side sessions** (`user_session`) with **Log In with Telegram (OIDC + PKCE)** for the web app and an initData exchange for the Mini App; legacy JWTs can read but not spend (#62)
- **Admin dashboard API**: Better Auth sign-in, analytics, transactions, members and bank-account reviews (#38, #39, #40, #41)
- **One BTC/LKR price**: Ceylon Cash BTC/USD × CeyPay USDT/LKR, with a 1-minute rate log used as a short fallback; CoinMarketCap is display-only (#46, #48, #52)
- **Ed25519-signed bot API** with approval polling, same-memo retries and the deposit callback (#49, #61)
- History: sales in `/transaction/list`, settlement and sale transfers marked in bot history, user avatar seed (#53, #57, #58, #59)
- Unit and e2e test suites with CI (#37)

#### Fixes and hardening

- Security, payment and code-quality review: subscription owner taken from the server-side order (not `custom_1`), Didit webhook replay and timestamp checks, settlement safety and alerting, config validation at startup (#36)
- Sell payout gaps (double pay, stuck order, double claim, deadlock), chargeback during settlement, 3-hourly reminders for items waiting on a human (#47)
- Each payment keeps its transfer memo across the release cutover, so earlier sends are still deduped (#65)
- One-line CMC errors with a failure cache, Telegram 429 backoff (#50)
- Bun lockfile, axios upgrade (#26, #35); Redis credential removed from docs (#34)

#### Developer

- Pending migrations run on startup in production (#44)
- External API calls and JSON log lines logged in development (#51)
- `payhere_order` renamed to `buy_order` (#55)

### Upgrading

- **18 new migrations** (`20261117…` to `20261129…`). Production applies them on startup.
- **New env vars required in production** (the app refuses to boot without them): `APP_URL`, `TELEGRAM_OIDC_CLIENT_ID`, `TELEGRAM_OIDC_CLIENT_SECRET`, `TRUST_PROXY`, `BASE_URL`, `BETTER_AUTH_SECRET`, `ADMIN_APP_URL`, `DIDIT_WEBHOOK_SECRET`, `CEYPAY_API_URL`, `CEYPAY_API_KEY_ID`, `CEYPAY_API_SECRET`, `BITCOINDEEPA_API_URL`, `BITCOINDEEPA_WALLET_ID`, `BITCOINDEEPA_PRIVATE_KEY_PEM` (Ed25519). With `SELL_ENABLED=true`, also `CEYPAY_WEBHOOK_PUBLIC_KEY` and the `R2_*` settings. See `.env.template`.
- **Deploy with the matching bot build**: the bot rejects V1-signed `/p2p/*` calls, and sends are Ed25519-signed.
- Register `BASE_URL/auth/telegram/callback` in BotFather for web login, and create the first dashboard admin with `bun run admin:create`.

[Unreleased]: https://github.com/bitcoindeepa/app-backend/compare/v2.1.0...HEAD
[2.1.0]: https://github.com/bitcoindeepa/app-backend/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/bitcoindeepa/app-backend/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/bitcoindeepa/app-backend/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/bitcoindeepa/app-backend/compare/5b13b46...v2.0.0
