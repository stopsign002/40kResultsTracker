# CLAUDE.md — 40k Results Tracker

Multi-user Warhammer 40,000 results tracker (10th and 11th edition; each game carries an `edition` flag, new games default to 11e) at **https://40k.thewheeliebois.com**. Friends log matches, browse and filter games, see a stats dashboard, and stake territory on a seeded "Theatre of War" map. Two ways in: `/games/new` (one-page form for a finished game, the only path for 10e) and `#/play` (the live tracker: a mobile-first wizard driven during an 11e game, autosaved to a server-side draft, co-editable by the opponent, spectatable, filed by one Submit).

## Stack

Node 22 (alpine) + Express 4 + Postgres 17 (shared box instance, db `40k_db`, user `40k_user`). Vanilla HTML/CSS/JS frontend, **no build step**, Chart.js and its date-fns adapter vendored in `app/vendor/` (the vhost CSP allows only `self` scripts; see the CSP comments in `40k.caddy`). Auth: bcrypt + express-session + connect-pg-simple (own users table, NOT the shared SSO). One container, `40k-api` (compose project `40kresultstracker`), on the external `web` network. **Caddy serves `app/` and `uploads/` straight off disk** (mount `../sites:/srv:ro` in the caddy container); Node only serves `/api/*`.

## Rules

- Server enforcement is the source of truth; client gating is UX only. Reads are public by design, writes need a session, `/admin/*` and `/ratings/*` need admin.
- No frameworks or bundlers. Build DOM with `el()` from `app/js/components.js`. Match existing patterns (`docs/ARCHITECTURE.md`).
- Idempotent SQL only: `CREATE ... IF NOT EXISTS`, `ON CONFLICT DO NOTHING`, guarded `ALTER` in `DO $$` blocks. Schema runs on every container start; migrations are not automatic beyond that (`docs/PITFALLS.md` #3).
- Parse ids with `lib/params.js`, never `parseInt`; never hand a raw request body to `audit()` (`docs/SECURITY.md`).
- camelCase on the wire, snake_case in the DB, converted at the boundary (`docs/PITFALLS.md` #1).
- Tests: run `bash scripts/test-unit.sh` before every deploy; run `bash scripts/test-live.sh` if you touch drafts, admin, `archive.js` or the schema. The live suite hits the real DB: fixtures are `zz_test_` users, and that name is also what keeps test runs from emailing people (`docs/TESTING.md`). Never suppress mail by unsetting `MAILER_URL`.
- Never overwrite `~/sites/base/conf.d/40k.caddy`; it is the only copy of the vhost (`DEPLOY.md`).
- Uploaded photos (`uploads/`, UUID filenames) are irreplaceable and public; they are mirrored to B2 by the box backup.
- Deploy: `cd ~/sites/sites/40kResultsTracker && git pull && docker compose up -d --build`. Logs `docker logs -f 40k-api`. Smoke test `curl --resolve 40k.thewheeliebois.com:443:127.0.0.1 https://40k.thewheeliebois.com/api/health` (NAT loopback does not work on this host). psql: `docker exec -it postgres psql -U 40k_user -d 40k_db`.
- Coding style: no comments unless the WHY is non-obvious; ES modules; every view is `export async function renderXxx(state, ...)`; every route module is `export default Router()`.

## Critical invariants (do not touch without thinking)

These are load-bearing. Changing any of them silently breaks production.

| Invariant | File | Why it's frozen |
|---|---|---|
| `MAP_SEED = 0xDEAD40` | `app/js/views/warmap.js` | The whole Theatre of War is a Voronoi computed from this seed. Change it and every faction's territory boundary jumps to a new shape for everyone, instantly invalidating the visual continuity that's the whole point. |
| `FACTION_HOMES` positions | `app/js/views/warmap.js` | Each faction's seed anchor sits at a hard-coded `[x, y]` in 0..1 space. Anchors are no longer drawn as fortresses — they're the invisible roots that drive the initial Voronoi assignment. Editing or reordering shifts every banner's seed site and reshapes the whole map. **Append new factions only; never edit or reorder.** |
| `FACTION_COLOURS` | `app/js/views/warmap.js` | Lore-matched (Blood Angels red, Salamanders green, etc). Treat as the canonical palette. |
| YAAB CSS variables | `app/css/style.css` | `--bg`, `--panel-bg`, `--accent`, `--font-display`, etc. were copied verbatim from the sister `yetanotherarmybuilder` site to keep visual consistency across the user's properties. Don't redesign — match. |
| 5 battle rounds | everywhere | `ROUNDS = [1,2,3,4,5]` in `app/js/game-rules.js` (imported by `game-form.js` **and** `live-game.js`); `ROUND_MIN`/`ROUND_MAX` in `api/lib/draft.js`; `CHECK (round_number BETWEEN 1 AND 5)` on every round-numbered table in `schema.sql` (`game_rounds`, `player_secondaries` — twice, incl. `drawn_round` — `player_challengers`, `game_draft_images`). Both 10e and 11e are 5-round games. |
| A draft is not a game | `api/routes/drafts.js`, `schema.sql` | In-progress games live in `game_drafts` / `game_draft_images` and **touch nothing in `games`**. This isn't politeness, it's structural: `games.points_limit` and `games.created_by_user_id` are `NOT NULL` and `game_players` has `CHECK (user_id IS NOT NULL OR guest_name IS NOT NULL)`, so a half-played game literally cannot be represented there. Nothing in the draft path touches `COUNTED_GAMES`, `v_game_player_stats`, `stats.js`, `warmap.js` or `ratings.js` — an in-progress game is therefore *incapable* of reaching the games list, the stats, the war map or the rankings. Don't "simplify" this by adding an `is_draft` flag to `games`. |
| The two localStorage draft keys are distinct | `game-form.js` vs `live-game.js` | `tg40k:newGameDraft` (the `/games/new` form's restore prompt) and `tg40k:liveDraft:<id>` (the live tracker's per-draft offline mirror) are separate namespaces on purpose. Merge or rename them and the "Restore unsaved game?" prompt on `/games/new` starts offering half-played live games. |
| Existing games are 10e | `schema.sql` edition migration | Every game logged before the `edition` column existed was 10th edition. The migration adds the column with `DEFAULT '10'` **and then** flips the default to `'11'` — so the backfill lands on 10e and only new rows get 11e. Don't "simplify" that to a single `DEFAULT '11'`; it would silently re-label the entire back catalogue. |
| No public signup | `routes/auth.js` (no register endpoint) | Admin creates all accounts via `POST /admin/users`. Login page must not have a "Sign up" link. |
| No game deletion **from `/games`** | `routes/games.js` (no DELETE) | Hiding is the normal move — `PATCH /admin/games/:id/visibility { hidden: true }` — because results are meant to be permanent. Deletion exists only as an admin escape hatch on the *admin* router (`DELETE /admin/games/:id`), and it **archives into `deleted_items`** rather than destroying anything. Don't add a DELETE to `games.js`. |
| Deletes **archive rows out**, they don't set a flag | `lib/archive.js`, `deleted_items` | The obvious design is `games.deleted_at` + `WHERE deleted_at IS NULL`. It would need gating **~20 queries** across the 13 endpoints in `stats.js`, `warmap.js`, `ratings.js`, the games list — and `v_game_player_stats`, which (see docs/API-AND-SCHEMA.md) already can't express the digital filter. Miss one and a deleted game leaks back into the stats or the war map, silently and permanently. Archiving the row-set *out* of the live tables means **nothing that reads `games` has to learn about deletion at all**. Don't "simplify" it back into a soft-delete column. |
| Bootstrap admin only when users table is empty | `lib/auth.js` `ensureBootstrapAdmin()` | After first run, `ADMIN_PASSWORD` env var is ignored. To recover, INSERT directly via psql. |

---

## Depended on by

- **Caddy vhost** `~/sites/base/conf.d/40k.caddy` reverse-proxies `40k-api:3000` (two blocks: `/api/events` SSE and `/api/*`) and serves `/srv/40kResultsTracker/{app,uploads}`.
- **monitor off-switch**: `~/sites/base/conf.d/00-switchedoff.caddy` reads `~/sites/sites/monitor/state/off/40kresultstracker`; creating that file takes the site down with a 503.
- **Box backup** `~/sites/base/backup.sh` (pg_dumpall includes `40k_db`; `uploads/` mirrored to `b2:homewebhost/media/40kResultsTracker`) and the monthly `~/sites/base/restore-test.sh` (checks `40k_db.games` row count).
- **Hourly bug-fixer** `~/sites/base/issue-solver.sh` maps `[40kResultsTracker]` issues to this repo; `~/sites/base/health-sweep.sh` lists the site.
- **mailer** README lists this site as a caller (this site is the client; see below).

## Depends on

- Postgres container `postgres:5432`, db `40k_db` (`DATABASE_URL` in `.env`).
- `mailer` container (`MAILER_URL`, `MAILER_TOKEN`); optional, notifications are skipped silently when unset.
- External docker network `web`; Caddy (shared proxy).
- `.env` (see `.env.example`); `ADMIN_USERNAME` / `ADMIN_PASSWORD` bootstrap the first admin only while the users table is empty.
- Optional: `scripts/test-unit.sh` mounts `~/sites/sites/yetanotherarmybuilder/app` read-only for the army-list format canary (skips if absent). The site also copies yaab's CSS variables.
- Not in the SSO group; the vhost strips the shared `wb_session` cookie.

## Doc map

| Doc | What lives there |
|---|---|
| `README.md` | how the site works for players and admins; features, permissions, known limitations |
| `DEPLOY.md` | install, update, Caddy vhost notes, photo storage, migrations, backups |
| `docs/ARCHITECTURE.md` | backend boot and route conventions, frontend routing and helpers |
| `docs/API-AND-SCHEMA.md` | HTTP endpoint table, DB tables, permission model |
| `docs/PITFALLS.md` | real bugs that happened |
| `docs/RECIPES.md` | add a mission pack, card, faction, chart, view, schema change, backfill |
| `docs/RECYCLE-BIN.md` | archive-on-delete, restore, FK scrub |
| `docs/SECURITY.md` | protections in force and accepted gaps |
| `docs/LIVE-TRACKER.md` | drafts, autosave, spectating, SSE co-editing, submit, UX decisions |
| `docs/GAME-FEATURES.md` | army lists, Fixed vs Tactical secondaries, chess clock, detachments, mission cards, terrain, photos, rankings |
| `docs/EDITIONS.md` | 10e vs 11e differences |
| `docs/WARMAP.md` | Theatre of War internals |
| `docs/TESTING.md` | the two suites and their harness gotchas |
| `docs/DECISIONS.md` | reversed decisions, one line each |
| `api/*/README.md`, `app/**/README.md`, `scripts/README.md` | module-internal conventions; the closest README wins |
