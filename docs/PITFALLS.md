# Common pitfalls

Real bugs that have happened. Read before touching the area named in each heading.

### 1. camelCase frontend ↔ snake_case database

The frontend sends and receives **camelCase** (`primaryScore`, `roundNumber`, `gameFormat`). The Postgres columns are **snake_case** (`primary_score`, `round_number`, `game_format`).

**Conversion happens at the boundary** — either when writing into the DB, or when shaping the response back to the client:

| Direction | Where the mapping lives |
|---|---|
| DB row → frontend (loading a game for edit) | `makeDraft()` in `app/js/views/game-form.js` |
| Frontend payload → DB INSERT | `createGame()` / `insertPlayerChildren()` in `api/lib/game-write.js`, plus the update handler in `api/routes/games.js` |
| `computeFinalScores(players, edition)` reads camelCase | `api/lib/game-scoring.js` — it operates on the request body before insert, never on DB rows |
| Live-tracker draft payload | `game_drafts.payload` (JSONB) is camelCase too — the same `serializeDraft()` shape — so submit needs no conversion of its own |

**The bug:** `computeFinalScores` once read `r.primary_score` instead of `r.primaryScore`, which made every game total to 0–0 → recorded as a draw forever. If you touch this function, **the keys must be camelCase** (it runs on the request payload, not on DB rows).

### 2. `rerender()` in `game-form.js` blows away input focus

The form view has a `rerender()` helper that clears the form root and rebuilds. **Don't trigger it on every keystroke** — only on structural changes (mission pack change, faction change, add/remove a card slot). For score inputs, mutate the draft state directly in the `change` listener; let the next structural rerender pick up the value.

`live-game.js` has the same closure and the same rule, with one extra wrinkle: because it persists on *every* mutation (see `docs/LIVE-TRACKER.md`), a score input must still write to `localStorage` + queue a PATCH without rerendering. `game-form.js` only saves its draft on a structural rerender, which is why typing a whole game's scores there never touched storage.

### 3. Schema migrations aren't automatic

`initSchema()` runs `schema.sql` on every container start. `CREATE TABLE IF NOT EXISTS` won't ALTER an existing table. To add a column to an existing table, append a guarded `ALTER TABLE` block — see the `player_challengers.round_number` migration in `schema.sql` for the pattern:

```sql
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name='X' AND column_name='Y'
  ) THEN
    ALTER TABLE X ADD COLUMN Y ...;
  END IF;
END $$;
```

**Put the block BELOW that table's `CREATE TABLE`, not wherever the other
migrations happen to live.** The guard only checks whether the *column* exists —
on a fresh database the *table* doesn't either, so an ALTER (or a
`CREATE INDEX`) placed earlier in the file throws, `initSchema()` aborts, and
**nothing at all gets created**. An existing install won't notice, because the
table is already there; only a new install or a restore-from-backup breaks.
This shipped once with the `game_images.is_map` migration sitting ~50 lines
above its own `CREATE TABLE`. Always smoke-test schema changes against an
empty database, not just the live one.

### 4. Caddy mount is read-only and roots at `app/`

`/srv/40kResultsTracker/app` is what's served. Backend code at `/srv/40kResultsTracker/api` is invisible to the public web. **Don't put anything sensitive in `app/`** assuming privacy.

### 5. NAT loopback isn't a thing on this host

`https://40k.thewheeliebois.com` from inside the host will time out. Smoke-test with:

```bash
curl --resolve 40k.thewheeliebois.com:443:127.0.0.1 https://40k.thewheeliebois.com/api/health
```

For real public-reach checks, ask the user to hit it from a phone on cellular.

### 6. Schema/seed are idempotent — extend them, don't rewrite

`schema.sql` uses `CREATE TABLE IF NOT EXISTS` everywhere; `seed.sql` uses `ON CONFLICT DO NOTHING`. Both run on every startup. Adding new INSERTs is safe; do not write seed entries that depend on previous seed runs having committed (no SELECT-then-INSERT-by-id patterns; use the `SELECT id, n FROM factions, (VALUES …) AS d(n) WHERE factions.name = '…'` cross-join pattern that's already in there).

### 7. Determinism in `warmap.js` — no `localeCompare`, no Object iteration on numeric-looking keys

The Theatre of War map MUST render byte-identically on every browser, OS and locale. This is the only "feature" the user has explicitly demanded for cross-device consistency. Things that quietly break determinism:

- **`String.prototype.localeCompare`** — uses the user's default locale. `'Bob::5'.localeCompare('alice::5')` can return different signs in `tr-TR` vs `en-US`. We hit this exact bug when two banners shared `first_seen_at` and the tiebreaker decided who claimed the closer seed site. **Always use codepoint comparison** (`a < b ? -1 : a > b ? 1 : 0`) in any sort that affects rendering.
- **Object property iteration** when keys could be integer-like. V8 reorders integer-string keys (`'42'`, `'7'`) before non-integer keys, regardless of insertion order. Our `unitKey` is `${player_key}::${faction_id}` so the `::` makes keys non-integer; iteration is insertion-order. If you ever change `unitKey` to a bare integer, switch to iterating an explicit array (the existing `sorted` array is the canonical order).
- **`ctx.measureText`** — font metrics differ by platform and installed fonts, so the label *wrapping* is not byte-identical everywhere. That's tolerated: it only moves glyphs. Keep it that way — never let a text measurement feed back into ownership, geometry or the RNG.
- **`Math.sin/cos`** — implementation-defined per ECMAScript spec. In practice modern V8/SpiderMonkey/JSC produce identical results, but a last-bit difference at a polygon vertex *could* flip a single grid cell's land-mask result. Hasn't bitten us yet; if it does, replace trig with a polynomial approximation.

When adding any new code that affects map output, run through this checklist mentally. The first symptom of a determinism break is "the map looks the same but territories are slightly differently shaped on Sarah's machine."

### 8. Player names are free-text but linked at save time

The new-game form has a single text input for each player's name (no registered/guest toggle). Internally we still store either `game_players.user_id` or `game_players.guest_name` — never both. **The save handlers run `resolvePlayerIdentities()` first** (in `lib/game-write.js`, called by `routes/games.js` *and* by draft submit): for each player whose `userId` is null, it looks up `users.display_name` (case-insensitive, active users only) and rewrites the row to `userId = <found>, guestName = null`. If no match, the row stays a guest.

Why it matters: on the war map, `army_name` only flows through when `gp.user_id` is set — a guest_name string never joins to `users`. Same for head-to-head and player-winrate stats: they group by `(user_id, guest_name)` together, so an unlinked guest_name="Alec" and a real user "Alec" would split into two leaderboard rows.

`seed.sql` ends with an idempotent `UPDATE game_players SET user_id = u.id, guest_name = NULL FROM users u WHERE …` that backfills historical rows the same way. Re-runs find no work once linked.

If you ever want a typed name to **stay** a guest even when it matches a registered user (e.g. a friend-of-a-friend with the same name as a member), you need to bypass `resolvePlayerIdentities` for that player — easiest path: prepend a marker like `"~Bob"` and strip it on display.

**The "I created the user account AFTER they already played as a guest" case.** This actually happens (Sarah played her first game while still a guest, you registered her account a week later). The historical games stay orphaned because `resolvePlayerIdentities` only fires at game-save time. Two fixes, neither involves a code change:

- **Per-user fix:** open each affected game in the form and click Save again. `resolvePlayerIdentities` runs against the now-existing user, rewrites `game_players.user_id`, and `recordBannerFirstSeen` writes the proper `user:<id>` row. This is what one-off cases want.
- **Bulk fix:** `docker compose restart 40k-api` re-runs `seed.sql` on boot, which contains an idempotent `UPDATE game_players SET user_id = u.id, guest_name = NULL FROM users u WHERE LOWER(u.display_name) = LOWER(gp.guest_name) AND u.is_active = TRUE`. One restart catches every newly-registerable guest at once.

After either fix the orphaned `banner_first_seen` row keyed `'guest:Sarah'` is left behind but is **harmless** — `routes/warmap.js`'s `active` CTE only emits player_keys derived from current `game_players` rows, so the orphan never appears in the rendered map. If clutter ever bothers you:

```sql
DELETE FROM banner_first_seen b
WHERE b.player_key LIKE 'guest:%'
  AND NOT EXISTS (
    SELECT 1 FROM game_players gp
    WHERE gp.guest_name IS NOT NULL
      AND b.player_key = 'guest:' || gp.guest_name
      AND gp.faction_id = b.faction_id
  );
```

**This helper now exists.** `api/lib/adopt-guest.js` (`previewGuests` + `promoteAllGuests`) is wired to **Admin → Guest Accounts → Promote guests** (`POST /admin/promote-guests`). It goes one step further than the old backfill: guests with **no** matching account get a brand-new **inactive** account (can't log in) so every player is a first-class entity for rankings etc. It migrates `banner_first_seen` (preserving `first_seen_at` + anchors) so the war map stays put — verified by a transaction-rollback dry run. Idempotent. Relatedly, `resolvePlayerIdentities` now matches **active or inactive** accounts (active preferred), so a future game typed with a promoted guest's name re-links to their account instead of re-fragmenting. The per-game / restart workarounds above still work for one-offs.

### 9. `live-game-mode` on `<body>` must be removed on teardown

`live-game.js` is the app's only full-bleed view: it adds `live-game-mode` to
`<body>`, and the CSS zeroes `main`'s `padding` and `max-width` so the wizard
runs edge to edge on a phone. Views in this codebase have **no unmount hook** —
`renderShell()` just replaces the DOM — so the class is dropped by a
`hashchange` listener the view installs itself, which fires as soon as the path
stops being `/play`. If you copy this pattern (or refactor the router), a leaked
class costs **every other route** its gutters and reads as "the whole site lost
its layout". Same listener also detaches `pagehide` / `visibilitychange` /
`live:draft.updated` and stops the chess-clock ticker, so removing it leaks a
timer as well.

### 10. SSE events echo back to their own sender

`/events` is a fan-out to *every* subscriber, including the client that caused
the write. In the live tracker two phones edit one draft, so an unfiltered
`draft.updated` means phone A's own PATCH comes straight back as a "remote"
change and clobbers whatever the user is typing mid-keystroke. Every PATCH
therefore carries a per-mount `clientId`, the broadcast carries it back as `by`,
and the receiver drops any event where `by === clientId` (then any event whose
`rev` isn't newer than what it already has). **Any future multi-writer event
needs the same guard.**

Related and just as load-bearing: **`GET /events` is public and unfiltered** (see
the permission table), so `draft.updated` carries only `{ id, rev, by }` — never
draft content. The receiving client re-reads through the auth-gated
`GET /drafts/:id`. Don't "optimise" by putting the payload on the wire; anyone
with the URL is subscribed.

### 11. A new upload route must be added to `IMAGE_UPLOAD_PATH`

`server.js` applies `express.json({ limit: '256kb' })` app-wide **before** the
routers, so a route-level parser with a bigger limit is dead code — the global
one 413s first. Upload routes are exempted by one regex:

```js
const IMAGE_UPLOAD_PATH = /^\/(?:games\/\d+\/images|maps\/\d+\/image|drafts\/\d+\/images)\/?$/;
```

It's POST-only and matched against `req.path`. This shipped broken once for game
photos — every real photo failed with "request entity too large" while the tests
passed, because the fixture was a 352-byte JPEG. It now has a **second
consumer** (`POST /drafts/:id/images`, which parses itself at 12mb inside
`routes/drafts.js`), so the trap is live again for whatever gets added third.
**Any size-limit test needs a realistically-sized payload.**

### 12. An async handler that throws kills the container

Express 4 doesn't await handlers and Node 22 exits on an unhandled rejection, so
an unguarded async throw (e.g. `POST /auth/login {"username":"admin","password":{}}`,
no session needed) takes the whole site down. `catchAsync()` (applied to every
mount) and `installRejectionGuard()` cover it, but the habit still matters:

- **Register routes inside the route module.** `catchAsync` walks the stack once,
  at mount time; anything added to a router afterwards is unwrapped.
- **Parse ids with `idParam` / `intParam` from `lib/params.js`**, not `parseInt`.
  `parseInt('abc')` is `NaN` (pg `22P02`) and `Number.isInteger(1e20)` is `true`
  while Postgres `integer` stops at 2147483647 (pg `22003`). `stats.js`,
  `warmap.js` and `seasons.js` haven't been converted yet.
- **Never hand a raw request body to `audit()`.** Build the payload explicitly.
  Doing otherwise puts plaintext passwords in `audit_log`, on screen in the admin
  panel, and in every offsite backup.

See `docs/SECURITY.md`.
