# Architecture (backend and frontend)

How the code is laid out. Per-module detail lives in each directory's README.

## Backend architecture

### Boot sequence (`api/server.js`)

0. **`installRejectionGuard()`** — the very first statement in the file, before
   the app object exists. See `docs/SECURITY.md`; without it a single async
   throw takes the whole container down.
1. Construct the Express app + session middleware (Postgres-backed via `connect-pg-simple`, table `session`, cookie **`tg40k.sid`**, `httpOnly` + `sameSite: 'lax'`, `secure` only when `NODE_ENV === 'production'`, 30-day `maxAge`). `app.set('trust proxy', 1)` — Caddy is in front.
2. Register **`/health`** inline, then apply `express-rate-limit` to `/auth/login` (20 attempts / IP / 15 min). It's the only limiter on the app.
3. Mount every router, each wrapped in **`catchAsync()`**: `/auth`, `/admin`, `/games` (twice — `images.js` **before** `games.js`), `/stats`, `/reference`, `/stats` again (warmap.js), `/events`, `/seasons`, `/ratings`, `/drafts`

   **`/drafts` is a top-level mount, not `/games/drafts`.** `games.js` has a
   `router.get('/:id')`, which would swallow `/games/drafts` as a game id and
   return an opaque 404 (or worse, a NaN query). Keeping drafts off the `/games`
   prefix also mirrors the invariant: a draft is not a game.

   `catchAsync` **rewrites the router's handler stack in place, at mount time**,
   so a handler registered on a router *after* it is mounted is not wrapped.
   Register routes in the route module, never from outside it.
4. Top-level error handler emits the uniform `{ error, code? }` body with status from `err.status`. Messages are replaced with `'internal error'` for any status ≥ 500, so a pg error's text never reaches a client. It special-cases 413 / `entity.too.large` into a human "that file is too large to upload" with `code: 'too_large'`
5. Then, inside an async IIFE: `initSchema()` (runs `schema.sql` then `seed.sql`, both idempotent) → `ensureBootstrapAdmin()` (if `users` is empty AND `ADMIN_PASSWORD` is set, insert the admin) → `app.listen(PORT)`. A failure here is the one deliberate `process.exit(1)` in the codebase — a box that can't migrate its schema must not serve traffic.

Steps 1–2 also install the split body parser: `express.json({ limit: '256kb' })`
runs app-wide **except** on paths matching `IMAGE_UPLOAD_PATH`
(`POST /games/:id/images`, `POST /drafts/:id/images`),
which parse themselves at 12mb inside `routes/images.js` / `routes/drafts.js`.
Add any new upload route to that regex or it will 413 before the handler is
reached — see pitfall #11.

### Route module convention

**Reads are public.** Only `admin.js` and `ratings.js` carry a top-level
`router.use(requireAdmin)`. `games.js`, `stats.js`, `warmap.js`,
`reference.js`, `events.js` and `GET /seasons` have **no** auth gate at all — an
anonymous visitor can browse the whole site — and `images.js`, `auth.js`,
`seasons.js` and `drafts.js` apply `requireAuth` / `requireAdmin` per route.
`drafts.js` is the one module where per-route isn't enough: its three GETs
(`/`, `/:id`, `/:id/images`) are **ungated like the rest of the site's reads**,
and on the write routes a session only gets you in the door — the handler then
has to establish *which seat you are* (see `docs/LIVE-TRACKER.md`). Don't add a
blanket `router.use(requireAuth)` to a read module: it would silently take the
site private. The template below is for a module that *should* be gated.

Whatever the module does about auth, `server.js` wraps it in `catchAsync()` at
mount time, so a handler may `throw` / reject freely and the top-level error
handler will shape the response — see `docs/SECURITY.md`.

A gated `routes/*.js` looks like:

```js
import { Router } from 'express';
import { requireAuth /* or requireAdmin */ } from '../lib/auth.js';

const router = Router();
router.use(requireAuth);   // or requireAdmin for admin.js

router.get('/foo', async (req, res) => { … });

export default router;
```

`auth.js` is special — it does NOT call `router.use(requireAuth)` at the top because login/logout must be reachable while logged out. Auth requirement is per-route via the `requireAuth` middleware passed inline.

### `lib/game-write.js` — the single INSERT path into `games`

There are now **two** callers that create a game — `POST /games` and
`POST /drafts/:id/submit` — so the write itself was lifted out of
`routes/games.js` into `lib/game-write.js`. If you add a third, call
`createGame`; don't hand-roll another INSERT, or the next column added to
`games` will be silently missing on one path.

- **`createGame(client, body, actorUserId) → Promise<gameId>`** — inserts the
  `games` row, both `game_players` rows and every child table. `client` must
  come from `withTx()`. It assumes `body.players[0]` and `[1]` exist, and reads
  camelCase throughout.
- **`insertPlayerChildren(client, gamePlayerId, p)`** — writes `game_rounds`, `player_secondaries`, `player_challengers` rows for one player. Always called inside `withTx()`.
- Also here: `resolvePlayerIdentities`, `resolveGameLookups`,
  `recordBannerFirstSeen`, `detachmentList` / `joinDetachments`,
  `notifyGameLogged`, `FORCE_DISPOSITIONS`.
- Two card-id helpers, and the difference between them is load-bearing:
  **`findCardId`** (match-only, used for secondaries) never inserts, whereas
  **`resolveCardId`** (challengers) does. **`dropDanglingCardIds`** runs *after*
  `resolveGameLookups` and degrades an unresolvable id to name-only. All three
  are explained in `docs/SECURITY.md`.

`createGame` deliberately does **not** own the surrounding pipeline. Each caller
keeps `validate… → resolvePlayerIdentities → computeFinalScores →
resolvePlayerTimes` before it, and `audit → broadcast('game.saved') →
notifyGameLogged` after — because the two paths validate differently (see the
live-tracker section) and submit has extra work to do afterwards.

**`computeFinalScores(players, edition)`** stays in `lib/game-scoring.js` — sums
`primaryScore` from rounds + `score` from secondaries + `score` from challengers,
recomputes `secondaryScore` per round from the cards, sets `result` to
`'win'/'loss'/'draw'`. **Manual winner override:** if `players[0].manualWinner`
is true → P1 wins; both true → draw; else falls back to score comparison. Reads
camelCase, not snake_case.

For game updates, `PUT /games/:id` keeps its own body and the pattern is **delete-then-reinsert all children** (rounds, secondaries, challengers) — there's no diff/patch. The transaction makes that safe.

### `lib/db.js` exports

- `pool` — pg `Pool` (use `pool.query` for one-offs)
- `withTx(async (client) => {...})` — wraps in BEGIN/COMMIT/ROLLBACK; pass `client` to inner queries
- `initSchema()` — boot-time only

### `lib/auth.js` exports

- `hashPassword(plain)` — bcrypt cost 12
- `verifyPassword(plain, hash)`
- `ensureBootstrapAdmin()` — boot-time only
- `requireAuth(req, res, next)` — 401 if no session
- `requireAdmin(req, res, next)` — 401 if no session, 403 if `role !== 'admin'`

---

## Frontend architecture

### Routing

Hash-based router in `app/js/app.js`:

```js
const routes = [
  { match: /^\/$/,                   handler: () => renderWarmap(state) },
  { match: /^\/war$/,                handler: () => renderWarmap(state) },
  { match: /^\/games$/,              handler: () => renderGamesList(state) },
  { match: /^\/play$/,               handler: () => renderLiveGame(state, null),                requireAuth: true },
  { match: /^\/play\/(\d+)$/,        handler: (m) => renderLiveGame(state, parseInt(m[1], 10)), requireAuth: true },
  { match: /^\/games\/new$/,         handler: () => renderGameForm(state, null),                requireAuth: true },
  { match: /^\/games\/(\d+)\/edit$/, handler: (m) => renderGameForm(state, parseInt(m[1], 10)), requireAuth: true },
  { match: /^\/games\/(\d+)$/,       handler: (m) => renderGameDetail(state, parseInt(m[1], 10)) },
  { match: /^\/stats$/,              handler: () => renderStats(state) },
  { match: /^\/players\/(.+)$/,      handler: (m) => renderPlayer(state, decodeURIComponent(m[1])) },
  { match: /^\/profile$/,            handler: () => renderProfile(state), requireAuth: true },
  { match: /^\/rankings$/,           handler: () => renderRatings(state), requireAdmin: true },
  { match: /^\/admin$/,              handler: () => renderAdmin(state),   requireAdmin: true },
  { match: /^\/login$/,              handler: () => renderLogin(state, () => navigate('/')) },
];
```

`route()` runs on `hashchange` and `load`. It tries `auth.me()` once and
tolerates failure — **no session is not an error**, it just means `state.user`
stays null and the shell renders a "Sign In" button instead of the user chip.
Only routes flagged `requireAuth` / `requireAdmin` redirect to `/login`; every
other view renders for anonymous visitors. Unmatched paths fall back to
`/games` when logged in and `/` (the war map) when not. Navigate from anywhere
with `window.__nav('/games')` — a global set in `app.js`. Handler throws are
caught into an error-boundary panel rather than a blank page.

`currentPath()` strips the query string before matching, which is what lets a
share link like `#/play/12?token=…` hit the bare `/^\/play\/(\d+)$/` route; the
view reads the token back out of `location.hash` itself.

Nav links come from `linkDefs` in `renderShell()`. Order: **Theatre of War,
Games, Stats**, then **New Game** (`/play`, the live tracker) and **Record Game**
(`/games/new`, the after-the-fact form) when there's a session, then **Rankings**
and **Admin** for admins. New Game sits before Record Game deliberately — during a
game it's the one you want. The labels are "New Game" (live) and "Record Game"
(after the fact) because players kept starting a game in the after-the-fact form
when it was labelled "New Game"; keep the verb on each label matching what the page does.

### View module convention

Every file in `app/js/views/` exports one async function: `export async function renderXxx(state, ...args)`. It returns a single root DOM node. Async `await reference.…()` calls happen up-front. Local helpers and a `rerender()` closure mutate a `draft` object and rebuild as needed.

### DOM helpers — use them, do not template-string

`components.js`:

- `el(tag, attrs?, children?)` — the workhorse. `attrs.class`, `attrs.style` (object), `attrs.onClick` etc. Children can be string, node, array, or null/false (skipped).
- `clear(node)` — empty children
- `toast(msg, kind?)` — bottom-right ephemeral toast (3s); kind `'error'` styles red
- `pill(text, kind?)` — a styled badge; kind `'win'`, `'loss'`, `'draw'`, `'first'`, `'hidden'`
- `fmtDate(d)` — YYYY-MM-DD
- `fmtDuration(seconds)` — `m:ss` / `h:mm:ss`; the inverse of `parseDuration()` in `game-rules.js`
- `fmtScore(n)` — score display helper
- `selectOptions(items, valueKey?, labelKey?, includeBlank?, blankLabel?)` — quick `<option>` array
- `confirmModal(...)` / `promptModal(...)` — always these, never native `confirm()` / `prompt()`

**Don't introduce React, Vue, lit-html, htm, or template-literal HTML.** This codebase is consciously framework-free; the `el()` pattern is consistent across every view. New code should match.

### Shared non-view modules

Three modules exist purely so `game-form.js` and `live-game.js` can't drift
apart. Extend these rather than re-implementing in a view:

- **`game-rules.js`** — every 40k rules constant and the score maths
  (`ROUNDS`, `DEFAULT_EDITION`, `MATCHED_PLAY_LAYOUTS`, `E11_PRIMARY_CAP`,
  `E11_SECONDARY_CAP`, `FORCE_DISPOSITIONS`, `PRIMARY_MATRIX`, `parseDuration`,
  `sumPrimary`, `sumSecondaries`, `sumSecondaryPoints`, `capLabel`,
  `calcTotal`). `calcTotal()` is a **hand-maintained mirror** of
  `computeFinalScores()` in `api/lib/game-scoring.js`, driving the live readout
  only — the server value is authoritative, but the two must agree or the number
  on screen changes when you hit Save.
- **`images.js`** — `shrink(file, maxDim, quality)`, the browser-side downscale
  every upload path goes through (game photos incl. the terrain shot, mid-game
  draft photos, zip batches).
- **`army-list.js`** — YAAB share-code decoding; see "Army lists" below.

### Back-button handling (`app/js/nav-stack.js`)

The app is hash-routed, so back moves between **routes**. Anything layered on top
of a route — the photo viewer, a modal, the live wizard's draw picker, a wizard
step — is invisible to history, so back skipped straight past it and left the
page. On a phone that reads as the app throwing you out.

```js
const layer = pushLayer((reason) => teardown());   // the BACK path
function close() { teardown(); layer.done(); }     // the own-means path
```

`teardown()` **must be idempotent** — both paths reach it. `reason` is
`'popstate'` (back) or `'route'` (a hash change tore the view down anyway).

**One sentinel, not one entry per layer.** The invariant is: *while any layer is
open, exactly one sentinel history entry sits above the route entry.* Back
consumes it, the top layer closes, and `arm()` puts it back if layers remain.

The obvious design — a history entry per layer, matched by id in `history.state` —
was tried and is worse in one specific, miserable-to-reproduce way: if a
`pushState` silently doesn't take (WebKit rate-limits them), back falls through to
the previous **route**, so a single press closes the overlay *and* navigates away
underneath it. One `pushState` per overlay session also keeps us clear of that
rate limit entirely. `arm()` swallows a failed push: the layer still works, it
just doesn't answer back that time.

`disarm()` uses `history.back()` on an entry pushed **with no url**, so it fires
`popstate` but not `hashchange` — the route is untouched.

Two more things it does:

- **A route change sweeps orphans.** Overlays are appended to `<body>`, not
  `#app`, so a route re-render doesn't remove them. On `hashchange` every layer
  is popped with reason `'route'` and `sweepOrphans()` removes any stray
  `.lb-overlay` / `.modal-overlay` and drops `lb-lock` from `<body>`. Add new
  overlay class names to that selector.
- **It is importable outside a browser** (`hasDom` guard), because the unit
  tests import `components.js`, and a bare `window.addEventListener` at module
  scope would throw before a single assertion ran.

Consumers: `components.js` (`confirmModal` / `promptModal` — back = cancel),
`lightbox.js` (the photo viewer, the only caller that reads `reason`), and
`live-game.js` twice (wizard step navigation, and the draw picker). Pinned by
`nav-stack.test.js` against a fake `History`.

### The stats dashboard on a phone

`/stats` must not scroll sideways. The cause when it did is worth remembering because it will
recur: **a grid item's default `min-width: auto` is its min-content width**, so a
single wide table inside a `.stat-card` widened the whole grid track and gave the
*page* a horizontal scrollbar. `.stat-card` has neither of the `overflow` rules
that `.panel` / `.panel-body` carry, so nothing contained it.

- `.stats-grid > * { min-width: 0 }` breaks the propagation; anything genuinely
  wider than its card scrolls **inside its own `.stats-scroll` wrapper**
  (`tableScroll()` in `stats.js`).
- Charts are sized from CSS (`.stats-chart`, `.is-tall`) with
  `maintainAspectRatio: false` on every Chart.js instance. Without it an 18-bar
  chart is ~14px per bar on a phone — unreadable and untappable. Row-driven
  heights come from `rowChartHeight()`.
- The **29×29 matchup matrix** renders twice and CSS picks: the grid above 700px,
  a faction-picker `<select>` + tappable row list below it. 29 columns of 28px
  cells whose only affordance is a `title` tooltip is not a thing a touch device
  can read or hit.
- **Calendar days select rather than navigate.** Tapping a lit day shows a
  readout with a separate "View games" button. A 11px cell is far too easy to
  hit by accident to make it a navigation.
- The `.stat-card[style*="grid-column"]` attribute-selector hack is **gone** —
  it's a real `.stats-span` class now. So is the last one: the 700px block's
  `.player-panel > div[style*="grid-template-columns"]` rule was removed
  because its `>` never matched `game-form.js`'s scoring grids (both are wrapped a level deeper), so they overflowed a phone viewport. They are `.sec-grid` /
  `.round-slot-grid` / `.round-slot` now — don't reintroduce the pattern.

### `api.js` shape

Always extend the right export object — never call `fetch` directly from a view:

```js
export const auth      = { me, login, logout, changePassword, updateMe, setArmies };
export const reference = { factions, detachments, missionPacks, missionDetails, users,
                            players, playerNames };   // players = unified user+guest picker
export const games     = { list, get, create, update };
export const gameImages = { list, upload, update, remove, url };   // url() → /uploads/<gameId>/<file>
export const drafts    = { list, get, create, patch, join, invite, uninvite, submit, remove };
export const draftImages = { list, upload, remove, url };          // url() → /uploads/drafts/<draftId>/<file>
export const stats     = { overview, factionWinRates, playerWinRates, factionMissionBreakdown,
                            factionDeploymentBreakdown, factionMatchups, headToHead,
                            firstTurnImpact, secondaryAverages, warmap, warmapTimeline,
                            detachmentWinRates, trends, player, calendar };
export const admin     = { users, createUser, updateUser, setVisibility, deleteGame, audit,
                            guestsPreview, promoteGuests,
                            deleted, restoreDeleted, purgeDeleted,     // the recycle bin
                            detachments, addDetachment, renameDetachment, deleteDetachment };
export const seasons   = { list, start };
export const ratings   = { leaderboard, suggest, history };   // admin-only
```

All requests `credentials: 'same-origin'`. Errors throw with `.status`, `.code` (server's `error.code`), and `.data` on the Error. Network failures throw with `status: 0` and `code: 'network'`.
