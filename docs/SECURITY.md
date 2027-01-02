# Security review: v1 findings and v2 fixes

Each finding links to the automated test that verifies the fix. All tests are in `tests/` and run with `npm test`; browser checks were run with Playwright.

| # | Severity | v1 finding | v2 fix | Verified by |
|---|---|---|---|---|
| S1 | Critical | Booking creation spread `req.body`, so clients could set `totalAmount`, `driver` and `driverConfirmed` | zod schemas strip unknown fields; fares are recomputed on the server from route and config | `rides.test.js`: "ignores client-supplied fare, driver and status fields" |
| S2 | Critical | Payment was cosmetic: the Stripe token was ignored and every booking was effectively free | Stripe PaymentIntents created from the stored fare; status read back from Stripe or a signed webhook; amount cross-checked; refunds on cancel | `chat-payments-security.test.js`: card payments block |
| S3 | High | Anyone could create the first admin on an empty database, through a public page | Public admin registration removed; admins are created by an admin or with `npm run create-admin` | `auth.test.js`: "there is no public admin registration endpoint" |
| S4 | High | Every unverified driver could list all customers' names, phones and emails | Drivers must be admin-approved; open requests show only the rider's first name and rating; contact details appear after acceptance | `rides.test.js`: happy path asserts no phone or email before accept |
| S5 | High | Race conditions: double acceptance, confirming cancelled bookings, double-booked rentals | Status-guarded atomic updates, partial unique indexes, atomic slot reservation | `rides.test.js` and `rentals.test.js`: concurrency tests |
| S6 | Medium | NoSQL operator injection in login | All input parsed by zod as primitive types | `auth.test.js`: "blocks NoSQL operator injection" |
| S7 | Medium | No rate limiting, no security headers | helmet (API), CSP and headers (Vercel), per-account login limit, per-IP limits on auth, quotes, geo, chat, support and PIN attempts | `auth.test.js`: "login is rate limited", "security headers" test |
| S8 | Medium | Raw Mongoose errors returned to clients | Central error handler: consistent `{error:{code,message}}`, no stack traces, 413 on oversized bodies | "errors are JSON without stack traces" |
| S9 | Medium | 7-day JWT in `localStorage`, no revocation; deleted users kept access | 15-minute access and 7-day refresh tokens in `httpOnly` `SameSite=Lax` cookies; `tokenVersion` revocation (sign out everywhere, password change or reset, suspension); account re-checked on every request | `auth.test.js`: sessions block |
| S10 | Medium | CORS allowed any `*.vercel.app` origin | Explicit allowlist (`FRONTEND_URLS`) plus an origin check on state-changing requests | "CORS only allows configured origins…" |
| S11 | Low | Public car list exposed booking ids; no unique indexes | Public API returns busy intervals only; case-insensitive unique indexes on username and email | `rentals.test.js`, `auth.test.js` duplicate tests |
| S12 | Info | Plaintext passwords possibly in the database | bcrypt (12 rounds), upgraded on login with a constant-time compare; migration reports remaining plaintext passwords | `auth.test.js`: legacy upgrade test |
| S13 | High | Refunds recorded at the same moment could add up to more than the customer had paid | The refundable amount is claimed in one atomic update | `edge-cases.test.js` |
| S14 | Medium | Live-update sockets stayed open after suspension, "sign out everywhere" or a password reset | Sockets are disconnected when the session is revoked | Checked by hand for "sign out everywhere", with a real socket client |
| S15 | Low | A chauffeur's decline reason was visible to the customer | Hidden from booking lists and from the timeline text | `edge-cases.test.js` |
| S16 | Low | Chat history with booking details stayed in the browser tab after sign-out | Cleared when the account changes | Browser check |
| S17 | High | Payments and refunds recorded at the same moment could overwrite each other's total; a retried payment was stored twice | One lock per booking for every money change (`core/lock.js`); payment requests carry an id and count once | `audit.test.js`: money tests |
| S18 | High | Changing the account email needed no password, so an unlocked phone was enough to take over an account through password reset | The current password is required, and older reset links stop working | `audit.test.js` |
| S19 | Medium | Typing a username with other letters or invisible characters gave fresh sign-in attempts; guessing the current password was not limited | Limits use a normalised key; 8 password checks per 15 minutes per account | `audit.test.js` |
| S20 | Medium | Anyone could flood an inbox with reset emails, or open tickets without limit through the chat | 3 reset emails per address per hour; chat tickets share the support limit | `audit.test.js` |
| S21 | Medium | Changing the password left live-update sockets open on other devices | Sockets are disconnected | `audit.test.js` |
| S22 | Medium | One customer could book two cars for the same time by sending both requests together | One lock per customer while booking or moving a trip | `audit.test.js` |
| S23 | Medium | Card payments (off in Phase 1): currency was not checked, a repeated webhook could turn a refunded payment back into paid, and money arriving after a cancellation was kept | All three handled | `audit.test.js`, with a stubbed Stripe client |
| S24 | High | Every demo account, including the admins, shared one password printed in the README | Removed from the code and docs (the seed reads one password per role from `.env`). In production nobody can sign in with the old one, and `npm run secure-demo` finds and changes accounts that have it | `audit.test.js` |
| S25 | High | Known vulnerabilities in dependencies (10 in the API, 5 in the web app) | Updated, including Mongoose 8 to 9; `npm audit` reports 0 in both (2 January 2027) | `npm audit`, full test suite |
| S26 | Medium | A server crash between holding a car and saving the booking left the car blocked | `repairSlots` runs every minute and frees or corrects such slots after 10 minutes | `audit.test.js` |
| S27 | Medium | Email addresses were never checked | A single-use link, valid for 24 hours, confirms the address. Nothing is blocked without it; operations sees who has not confirmed | `audit.test.js` |

`access-matrix.test.js` calls every route without the right role and fails if a new route forgets its check.

## Also added

- Ownership checks on every booking read and write (customers see only their own; drivers only assigned jobs or eligible open requests). Covered by the IDOR tests.
- The 4-digit ride PIN is never sent to drivers, and drivers are limited to 10 start attempts per 10 minutes.
- Password reset: 256-bit single-use tokens stored as SHA-256 hashes, a 30-minute expiry, the same response whether or not the email exists, and all sessions revoked on reset.
- Chat: identity comes only from the session; message size and count limits; no account data sent to the AI provider. Tested by "booking lookups … only ever show the caller's own bookings" and "never sends account data".
- An audit log for sign-ins, admin changes, booking transitions and payments, kept for 180 days.
- Login redirect accepts same-site paths only.
- Dependencies: `npm audit` reports 0 known vulnerabilities in both the API and the client (2 January 2027). Run it again regularly; new ones are found all the time.

## Remaining risks

- Old commits of this repository contain database credentials. They must be treated as leaked: change those database passwords, because deleting the lines later does not remove them from history.
- Per-IP limits trust the proxy headers set for Vercel and Render. A caller who reaches the Render address directly may be able to fake its IP; per-account limits still apply.
- Rate-limit counters are in memory, so they reset on restart and are per server.
- Phone numbers are not verified. Verification and reset emails need SMTP configured.
- Free map services have no SLA (see DEPLOYMENT.md).
- Card payments were tested against a stubbed Stripe client. They have not been run end to end with real Stripe test keys, because no keys were available.
- The CSP keeps `style-src 'unsafe-inline'`, which Emotion/MUI requires.
