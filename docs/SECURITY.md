# Security: protections in force and accepted gaps

Read before touching auth, parsing, uploads, mail or the Caddy vhost.

## Protections that must stay

- **No async throw may reach the process.** Express 4 does not await handlers and
  Node 22 exits on an unhandled rejection. `lib/async-routes.js` `catchAsync(router)`
  wraps every handler at mount time (all mounts in `server.js`); handlers added to a
  router *after* mounting are not wrapped, so register routes inside the route module.
  `installRejectionGuard()` is the backstop. The global error handler replaces the
  message for any status >= 500.
- **Parse ids with `lib/params.js`** (`idParam`, `intParam`), never `parseInt`:
  Postgres `integer` stops at 2147483647 and `Number.isInteger(1e20)` is true. A
  bad id must be `null` -> 4xx, not a pg error -> 500.
- **Never audit a raw request body.** `PATCH /admin/users/:id` strips `password`
  and writes `passwordChanged: true`; build audit payloads from an explicit
  allow-list. Plaintext in `audit_log` ends up on screen and in every backup.
- **Draft seat merge bounds the index** (`mergeSeats` in `lib/draft.js`: only 0 and 1).
  A game has two seats; an unbounded index let a tiny PATCH allocate gigabytes.
- **Secondaries are match-only** (`findCardId` in `lib/game-write.js`, no INSERT), so a
  typo never enters the shared mission pack; `player_secondaries.card_name` is
  denormalised and is what views display. Challengers still auto-insert
  (`resolveCardId`) on purpose: the 11e secondary deck is a fixed published 18 and
  the challenger list is not.
- **`dropDanglingCardIds`** runs after `resolveGameLookups` (not before, or the name
  would be re-resolved and re-create the deleted pack row); it degrades an
  unresolvable `cardId` to name-only so a long game stays fileable.
- **No raw pg text to clients.** `routes/games.js` logs server-side and returns a fixed message.
- **Uploads:** UUID-only filenames (no user-controlled path part); new upload
  routes must be added to `IMAGE_UPLOAD_PATH` (pitfall #11).
- **CSRF** is covered by `sameSite: 'lax'` plus JSON-only body parsing.
- **No SQL injection / mass assignment:** every `${table}` interpolation is a fixed
  internal allow-list (`archive.js` `RESTORABLE`, `game-write.js` literal pairs).
- **`wb_session` strip** on both `reverse_proxy` blocks in `~/sites/base/conf.d/40k.caddy`
  (this site is not in the SSO group); see DEPLOY.md.
- **Reads are public by design**, writes need a session, `/admin/*` and `/ratings/*` need admin.
  Do not try to LAN-gate with Caddy `remote_ip` (does not block WAN on this host).
- **The session proves identity only.** `requireAuth` / `requireAdmin` (`lib/auth.js`)
  re-read `role` and `is_active` from `users` on every gated request and write the
  fresh role back to `req.session.role` (images.js and drafts.js check it directly),
  so deactivating or demoting someone applies on their next request. `GET /auth/me`
  also refuses an inactive user. `POST /auth/login` calls `session.regenerate()`
  before setting the user, so a pre-login cookie never becomes an authenticated one
  (session fixation). Pinned by `api/test/integration/session-auth.test.js`.
- **Tests must not email real people**: `isFixtureActor()` in `lib/mail.js` (see `docs/TESTING.md`).

## Accepted gaps

- `ADMIN_PASSWORD` stays in `.env` after bootstrap (ignored but readable).
- Backups to B2 are unencrypted.
- The global error handler returns `err.code` verbatim (a pg SQLSTATE leaks the class of failure, not the text).
