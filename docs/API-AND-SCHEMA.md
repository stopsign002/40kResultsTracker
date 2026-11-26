# HTTP API, DB schema, permission model

Reference tables. Schema source of truth is api/db/schema.sql.

## HTTP API reference

**Reads are public; writes need a session.** The `Auth` column below is the
truth — `public` means no session at all, `auth` means `requireAuth`, `admin`
means `requireAdmin`. Responses are JSON. Errors return the uniform shape
`{ error: '<message>', code?: '<string>' }` with status from `err.status`
(default 500); 413s are rewritten to a friendly message with `code: 'too_large'`.
Login is rate-limited to 20 attempts / IP / 15 min.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | public | `{ ok: true }` |
| POST | `/auth/login` | public | `{ username, password }` → user object; sets session |
| POST | `/auth/logout` | public | destroys session; no guard, so it returns `{ ok: true }` even when nobody is logged in |
| GET | `/auth/me` | auth | current user `{ id, username, displayName, role, armyName, promptRoundPhoto, armies }` |
| PATCH | `/auth/me` | auth | self-serve update: `{ armyName?, promptRoundPhoto? }`. Dynamic SET: an omitted field is untouched (a partial update can't wipe the other field — it did once); `armyName: ''` clears to NULL |
| PUT | `/auth/me/armies` | auth | replace the user's whole registered-army list: `{ armies: [{ factionId, name?, isPrimary? }] }` → `{ armies: [{ id, factionId, name, isPrimary, position }] }`. Delete-then-reinsert like `PUT /games/:id`; ≤1 primary (first defaults when none flagged), ≤50 entries, names ≤120 chars; 400 `bad_faction` / `multiple_primary`. Quick-pick data only — `game_players.faction_id` stays authoritative per match |
| POST | `/auth/change-password` | auth | `{ currentPassword, newPassword }` |
| GET | `/reference/factions` | public | `[{ id, name }]` |
| GET | `/reference/factions/:id/detachments` | public | `[{ id, name }]` — UNION of seeded + free-text from past games |
| GET | `/reference/mission-packs` | public | `[{ id, name }]` |
| GET | `/reference/mission-packs/:id/details` | public | `{ primaryMissions, deploymentMaps, missionRules, secondaryCards, challengerCards }` |
| GET | `/reference/users` | public | active users `[{ id, username, display_name, armies }]` — `armies` is the registered list (ordered, `isPrimary` flagged) so the game forms can quick-pick without an N+1 |
| GET | `/reference/player-names` | public | distinct names from past games (for autocomplete) |
| GET | `/reference/players` | public | unified player picker — every entity that has appeared in a game, registered or guest: `[{ key, label }]` where `key` is the canonical `user:<id>` / `guest:<name>` accepted by `/games?playerKey=` |
| GET | `/games` | public | filtered list (q params: `playerUserId`, `playerKey` (`user:<id>`\|`guest:<name>`), `playerFaction`, `opponentFaction`, `missionPack`, `primaryMission`, `deploymentMap`, `format`, `playMedium` (`physical`\|`digital`), `edition` (`10`\|`11`), `dateFrom`, `dateTo`, `includeHidden`, `q` (free-text search over notes / tournament / location / player names / army-list paste), `limit` (default 100), `offset`). `opponentFaction` is only applied when `playerFaction` is also set |
| GET | `/games/:id` | public | full game with `players[]`, each with `rounds[]`, `secondaries[]`, `challengers[]` |
| POST | `/games` | auth | create game; payload is the camelCase draft shape — see `serializeDraft()` in `game-form.js`; auto-attached to active season |
| PUT | `/games/:id` | auth | replace game; same payload as POST |
| GET | `/games/:id/images` | public | `[{ id, file_name, thumb_name, caption, is_thumbnail, is_map, width, height, uploaded_by_name }]` |
| POST | `/games/:id/images` | auth | `{ dataUrl, thumbDataUrl?, width?, height?, caption?, isMap? }` — base64 data URLs, already downscaled in the browser. 12mb body limit on this route only. Responds **201**. Server-side caps: `MAX_IMAGE_BYTES` 8MB **decoded** (413), `MAX_PER_GAME` 40 photos (409), MIME must be jpeg/png/webp (415) |
| PATCH | `/games/:id/images/:imageId` | auth | `{ isThumbnail?: true, caption?: string, isMap?: boolean }` — each flag is clear-then-set, because the partial unique index rejects a second winner while the old one is still flagged |
| DELETE | `/games/:id/images/:imageId` | auth | uploader or admin only; unlinks both files |
| GET | `/drafts` | **public** | **every** in-progress game, not just yours — `submitted_at IS NULL`, yours sorted first, then newest `updated_at`. A game nobody can find is a game nobody can watch. Each row carries enough to render a list card: `isOwner`, `viewerSeat`, `playedAt`, `pointsLimit`, `playerNames[]`, `playerFactionIds[]`, `scores[]` (the running total per seat, from the real `computeFinalScores` — `[null, null]` until both seats exist) |
| POST | `/drafts` | auth | body **is** the initial payload, stored verbatim as JSONB → `{ id, shareToken, rev }`. Responds **201** |
| GET | `/drafts/:id` | **public** | the full draft + `images[]`, plus computed `viewerSeat` (1 = owner, 2 = opponent, `null` = spectator) and `isOwner`. `share_token` is returned to the **owner only** — it is the join credential. Reads are public like games/stats/the war map; writing is what's gated |
| PATCH | `/drafts/:id` | auth, **seat-scoped** | the autosave endpoint. `{ baseRev, clientId, patch, currentStep }` → `{ rev, stale }`. Read-merge-write under `SELECT … FOR UPDATE` in `withTx`. 403 if an invited opponent tries to write anything but their own seat; 409 once submitted. Broadcasts `draft.updated`. See `docs/LIVE-TRACKER.md` |
| POST | `/drafts/:id/invite` | owner | `{ userId }` → `{ ok: true, opponentUserId }`. 400 self / non-integer, 404 unknown or inactive user, 409 someone already joined |
| DELETE | `/drafts/:id/invite` | owner | clears the opponent back to null → `{ ok: true, opponentUserId: null }` |
| POST | `/drafts/:id/join` | auth + `{ token }` | claim the opponent seat via a share link → `{ id, viewerSeat: 2, isOwner: false, rev }`. Idempotent for the current opponent; 409 if someone else got there first; 400 if you own it |
| POST | `/drafts/:id/submit` | owner | file the draft as a real game → `{ gameId }`. Forces `edition: '11'`. 409 if already submitted, 400 with a player-facing message from `validateDraftSubmit` |
| DELETE | `/drafts/:id` | owner **or admin** | discard — **archived into `deleted_items`**, and the `UPLOAD_DIR/drafts/<id>/` photo folder is deliberately left on disk so a restore comes back with its pictures. The one place admin *is* a bypass, so abandoned games can be cleared out |
| GET | `/drafts/:id/images` | **public** | `[{ id, file_name, thumb_name, caption, round_number, is_map, width, height, uploaded_by_name }]` |
| POST | `/drafts/:id/images` | owner or opponent | same base64 contract as `POST /games/:id/images` (12mb body limit on this route only, same `MAX_IMAGE_BYTES` / MIME caps, 40 photos per draft). Takes an optional `roundNumber` so a shot lands on the round it was taken in, and an optional `isMap: true` for the terrain-layout shot taken on Setup — clear-then-set inside one transaction, since the partial unique index allows one per draft. Responds **201**; 409 once submitted |
| DELETE | `/drafts/:id/images/:imageId` | uploader or draft owner | unlinks both files |
| GET | `/stats/overview` | public | totals + recent activity |
| GET | `/stats/faction-winrates` | public | per-faction W/L/D + win% + avg score |
| GET | `/stats/player-winrates` | public | per-player W/L/D + win% (groups by user_id OR guest_name) |
| GET | `/stats/faction-mission-breakdown?factionId=N` | public | how a faction performs across primary missions |
| GET | `/stats/faction-deployment-breakdown?factionId=N` | public | by deployment map |
| GET | `/stats/faction-matchups` | public | full A-vs-B matrix (every faction pair with games) |
| GET | `/stats/head-to-head?userA=N&userB=M` | public | every game between two users |
| GET | `/stats/first-turn-impact` | public | win% comparison going first vs second |
| GET | `/stats/secondary-averages` | public | per-card pick count + avg score |
| GET | `/stats/detachment-winrates[?factionId=N]` | public | per-`(faction, detachment_name)` W/L/D + win% |
| GET | `/stats/trends` | public | `{ monthlyGames, monthlyAvgScore, factionPopularity }` |
| GET | `/stats/calendar[?days=365]` | public | `[{ date, games }]` — fuels the heatmap. `days` is capped at 730 |
| GET | `/stats/player/:playerKey` | public | profile + per-faction + streaks + registered `armies` (always `[]` for a guest key) for `'user:<id>'` or `'guest:<name>'` |
| GET | `/stats/warmap[?season=N][&through_game_id=N]` | public | array of (player, faction) banners: `player_key`, `player_name`, `army_name`, `faction_id`, `faction`, `games`, `wins`, `losses`, `draws`, `avg_score`, `adjusted_points`, `win_rate`, `territory_score`, `first_seen_at`, `anchor_x`, `anchor_y`. Defaults to the active season. `through_game_id` truncates the aggregation at that game in `(played_at, id)` order — that's what the time-travel slider scrubs. Also lazily back-fills any missing `banner_first_seen` row. |
| GET | `/stats/warmap-timeline[?season=N]` | public | the season's games in chronological order with enough metadata to label a slider tick: `id`, `played_at`, `p1_name`/`p2_name`, `p1_faction`/`p2_faction`, `p1_result` |
| GET | `/seasons` | public | every season + games count |
| POST | `/seasons` | admin | `{ name, mapSeed? }` — closes current, opens new (broadcasts `season.changed`) |
| GET | `/admin/users` | admin | all users including inactive; includes `last_login_at` |
| POST | `/admin/users` | admin | `{ username, displayName, password, role, armyName? }` |
| PATCH | `/admin/users/:id` | admin | `{ displayName?, role?, isActive?, password?, armyName? }` |
| PATCH | `/admin/games/:id/visibility` | admin | `{ hidden: bool }` (broadcasts `game.saved`) |
| DELETE | `/admin/games/:id` | admin | **archives into `deleted_items`** and hard-deletes the originals (children cascade). Photo files are deliberately **left on disk** so a restore comes back with its pictures (broadcasts `game.saved` with `action: 'delete'`). See `docs/RECYCLE-BIN.md` |
| GET | `/admin/deleted` | admin | the recycle bin, newest first: `[{ id, kind, original_id, label, deleted_by_name, deleted_at, canRestore }]`. `canRestore` is false when the original id is occupied in the live table again — the re-insert would collide on the primary key |
| POST | `/admin/deleted/:id/restore` | admin | re-insert the archived row-set → `{ ok, kind, restoredId, repaired }`. `repaired` lists what the FK scrub had to change (see `docs/RECYCLE-BIN.md`). Broadcasts `game.saved` or `draft.updated` |
| DELETE | `/admin/deleted/:id` | admin | **permanent.** Drops the bin row and unlinks the photo bytes — the only path that touches the files |
| GET | `/admin/detachments?factionId=N` | admin | the faction's detachment library: `[{ id, name, games, inLibrary }]`. A FULL OUTER JOIN of the `detachments` rows against the names actually used in games, so a name recorded before promotion existed still shows (with `id: null`, `inLibrary: false`) |
| POST | `/admin/detachments` | admin | `{ factionId, name }` → adds to the library. 409 if it's already there (case-insensitively) |
| PATCH | `/admin/detachments` | admin | `{ factionId, from, to }` — rename across the library **and every game that used the old name**. Renaming onto a name that already exists is a **merge**; a seat that held both spellings is de-duplicated and its derived `game_players.detachment_name` recomputed. Returns `{ ok, seatsUpdated, merged }` |
| DELETE | `/admin/detachments?factionId=N&name=…` | admin | drop a library entry. **409 `in_use`** while any recorded game still uses the name — rename/merge it instead, or the autocomplete UNION would just resurrect it |
| GET | `/admin/audit[?limit=100]` | admin | recent audit_log rows DESC by created_at; `limit` is capped at 500 |
| GET | `/admin/guests/preview` | admin | read-only: which guests a promotion run would `create` vs `link` |
| POST | `/admin/promote-guests` | admin | promote all unlinked guests to inactive accounts (idempotent, war-map-safe) |
| GET | `/ratings/leaderboard[?marginOfVictory=true&model=glicko\|whr]` | admin | ranked players: `displayFloor` (confidence-adjusted, the rank/headline value), `displayRating` (raw "est"), `rd`, `confidence`, W/L/D, `provisional`, `inMainPool`. **`model` defaults to `whr`** (whole-history). |
| GET | `/ratings/suggest?present=1,2,3[&marginOfVictory=true&model=…]` | admin | up to 4 balanced pairing configs with predicted win-% + last-met; `bye` if odd. `present` is a comma-separated user-id list and needs **at least two** ids (400 otherwise) |
| GET | `/ratings/history[?marginOfVictory=true&model=…]` | admin | every player's day-by-day series for the compare chart `[{ userId, displayName, series:[{x,y}] }]` (y = confidence floor; carried forward to today) |
| GET | `/events` | public | Server-Sent Events stream; emits `game.saved`, `season.changed`, `draft.updated`. Comment heartbeat every 25s. The subscriber records `req.session?.userId` when there is one, but a session is **not** required — anonymous viewers get live updates too, which is exactly why `draft.updated` carries **no draft content**, only `{ id, rev, by }` |

**Total: 69 endpoints** in `routes/*.js`, plus `/health` defined inline in `server.js`. Cross-check:

```bash
grep -hE "router\.(get|post|put|patch|delete)\(" api/routes/*.js | wc -l
```
 `/ratings/*` and the two guest endpoints are admin-only; ratings are computed on the fly (no tables).

---

## DB schema reference

Tables (snake_case throughout):

| Table | Purpose | Key columns |
|---|---|---|
| `users` | account holders | id, username (unique), display_name, password_hash, role ('user'\|'admin'), is_active, army_name (optional, shown on the war map), prompt_round_photo (BOOLEAN NOT NULL DEFAULT TRUE — the live tracker's between-rounds "snap a photo?" nudge; opt-out from My Profile), last_login_at (TIMESTAMPTZ, NULL = never — stamped by `POST /auth/login` only, so a returning user on a live 30-day cookie does **not** refresh it; backfilled from `audit_log` `auth.login` rows by seed.sql) |
| `session` | express-session storage | sid, sess (json), expire — auto-managed by `connect-pg-simple` |
| `factions` | parent codex factions | id, name (unique), parent_id (nullable, currently unused) |
| `user_armies` | a player's registered armies — profile/quick-pick data only; nothing FKs into it and no stats/warmap query reads it. Written only by `PUT /auth/me/armies` (replace-the-whole-list) | id, user_id (CASCADE), faction_id (CASCADE), name (optional free text), is_primary (partial unique index: at most one per user), position, created_at |
| `detachments` | seeded per-faction detachments — autocomplete only; UNIONed with free-text `game_players.detachment_name` from past games. Consumed by `/stats/detachment-winrates`. | id, faction_id, name; UNIQUE (faction_id, name) |
| `mission_packs` | e.g. Pariah Nexus, Leviathan | id, name (unique) |
| `primary_missions` | e.g. Take and Hold | id, mission_pack_id, name |
| `deployment_maps` | e.g. Hammer and Anvil; also the 11e `Layout A/B/C` rows | id, mission_pack_id, name. **Name only** — a terrain photo is of the table one game was played on, so it lives on `game_images.is_map`, never here |
| `mission_rules` | e.g. Chilling Rain | id, mission_pack_id, name |
| `secondary_cards` | tactical or fixed | id, mission_pack_id, name, card_type ('tactical'\|'fixed') |
| `challenger_cards` | Pariah Nexus Secret Missions ; 4 cards: Command Insertion, War of Attrition, Unbroken Wall, Shatter Cohesion | id, mission_pack_id, name |
| `games` | the match record | id, created_by_user_id, played_at (DATE), game_format, points_limit, mission_pack_id, primary_mission_id, deployment_map_id, mission_rule_id, turn_count, end_condition ('normal'\|'concession'\|'tabled'), tournament_*, location, notes, hidden_from_stats, play_medium ('physical'\|'digital' — digital = Tabletop Simulator), edition ('10'\|'11' — DB default '11'; pre-existing rows backfilled to '10'), season_id (FK seasons.id), created_at, updated_at |
| `game_players` | exactly 2 per game | id, game_id, seat (1\|2), user_id (nullable), guest_name (nullable — at least one required), faction_id, detachment_id (legacy), detachment_name (**DERIVED** — `player_detachments` joined with ', '), force_disposition (**11e only**, 5-value CHECK), primary_mission_id + primary_mission_name (**11e only** — each player picks their own primary; NULL on 10e games, which use the game-level column), time_seconds (chess clock — **derived** as the sum whenever any round is clocked, unless time_is_manual), time_is_manual (BOOLEAN NOT NULL DEFAULT FALSE — the total was set by hand and outranks the rounds; the escape hatch for live-tracked games, which arrive fully clocked), secondary_mode ('tactical'|'fixed', **11e only**, NOT NULL DEFAULT 'tactical' — chosen per player and in secret, so the two seats can differ), army_list_code, went_first, is_attacker, final_score, result ('win'\|'loss'\|'draw') |
| `game_rounds` | per-round score per player | id, game_player_id, round_number (1-5), primary_score, secondary_score, cp_remaining, time_seconds (optional chess-clock split); UNIQUE (game_player_id, round_number) |
| `player_secondaries` | per-round secondary scoring | id, game_player_id, round_number (10e: the round scored; **11e: the round the card SCORED, NULL if it never did**), drawn_round (**11e only** — the round it entered hand; NULL on 10e where draw and score coincide, and always NULL for a Fixed mission, which is chosen not drawn), card_id, card_name, score, was_discarded. **A Fixed mission holds ONE ROW PER SCORING ROUND** — there is no uniqueness constraint on (game_player_id, card_id), and that is what lets a card that is never discarded score every round |
| `player_challengers` | per-round challenger scoring | id, game_player_id, card_id, card_name, round_number (nullable), completed, score |
| `game_images` | photos attached to a game; **bytes live on disk**, not in Postgres | id, game_id (CASCADE), uploaded_by_user_id, file_name, thumb_name, caption, is_thumbnail, is_map, width, height, bytes, created_at. Two partial unique indexes — `(game_id) WHERE is_thumbnail` (cover) and `(game_id) WHERE is_map` (terrain layout). The flags are independent, so one photo can be both |
| `player_detachments` | a player's detachments; 11e allows more than one. **Source of truth** — `game_players.detachment_name` is the derived display string | id, game_player_id (CASCADE), detachment_id (nullable), detachment_name, sort_order |
| `banner_first_seen` | one row per (player_key, faction_id); `first_seen_at` is set on save and **never updated** — the war map's seed-claim order (and thus its cross-regen geographic stability) depends on this | player_key, faction_id, first_seen_at, anchor_x + anchor_y (REAL, nullable — the banner's own map anchor; NULL falls back to `FACTION_HOMES`); PK (player_key, faction_id) |
| `seasons` | one row per Theatre-of-War season; only one `is_active = TRUE` (enforced by partial unique index). `map_seed` drives the canvas geometry for that season — archived seasons render with their own continent. | id, name, map_seed (BIGINT), started_at, ended_at, is_active, created_at |
| `game_drafts` | **in-progress games** for the live tracker. Deliberately NOT a row in `games` — see the invariant table. Retired, not deleted, on submit: `submitted_at` is stamped and the row stays. | id, owner_user_id (FK users CASCADE), opponent_user_id (FK users SET NULL — the invited second phone), share_token (TEXT UNIQUE, the join link), **payload (JSONB)** — exactly the camelCase shape `serializeDraft()` produces in `game-form.js`, so submit is a straight hand-off — current_step (TEXT, `'setup'` \| `'round1'`..`'round5'` \| `'summary'`; plain TEXT, no CHECK), rev (INTEGER, bumped on every accepted PATCH), **submitted_at** (TIMESTAMPTZ, NULL = still in progress — this and *not* `submitted_game_id` is what "finished" means), submitted_game_id (FK games **SET NULL** — a pointer for navigation only; it goes NULL if the resulting game is later hard-deleted, which is exactly why the lifecycle flag had to be separated from it), **started_notified_at** (TIMESTAMPTZ, NULL = not yet announced — the once-only guard for the "game started" email; see `docs/LIVE-TRACKER.md`), created_at, updated_at. Two **partial** indexes on owner / opponent `WHERE submitted_at IS NULL` |
| `game_draft_images` | photos taken mid-game; same bytes-on-disk rule as `game_images`, under `UPLOAD_DIR/drafts/<draft_id>/`. On submit the files are `fs.rename`d into `UPLOAD_DIR/<game_id>/` and re-created as `game_images` rows, `is_map` included | id, draft_id (CASCADE), uploaded_by_user_id, file_name, thumb_name, caption, round_number (nullable, CHECK 1-5 — which battle round the shot belongs to; NULL = a Setup-step photo), is_map (the terrain-layout shot, partial unique index `(draft_id) WHERE is_map` — two would collide on the game's own index at relink and the second would be dropped), width, height, bytes, created_at |
| `audit_log` | append-only audit trail of every write action (game create/update/delete/visibility, user create/update, login, password change, season start). `payload` is JSONB — **never** the raw request body; see "Recycle bin and the audit log" | id, actor_user_id (FK ON DELETE SET NULL), actor_username, action, target_type, target_id, payload (jsonb), created_at |
| `deleted_items` | **the recycle bin.** One row per deleted game or draft, holding the whole row-set as JSON so it can be re-inserted verbatim. Lives at the very bottom of `schema.sql`. | id, kind (TEXT CHECK IN `'game'`/`'draft'`), original_id, label (what the admin panel shows), **payload (JSONB)** — `{version:1, tables:[{name, rows:[…]}]}` in dependency order — deleted_by_user_id (FK users SET NULL), deleted_by_name, deleted_at; **UNIQUE (kind, original_id)** so the same id can't be banked twice. Index on `deleted_at DESC` |

### View

`v_game_player_stats` — denormalised one-row-per-`game_player` view with columns from `games` joined and the opposite seat's player joined as `opponent_*`. Use it for stats queries that need "this player's row + their opponent in one shot".

**It predates 11e and seasons.** It exposes only the *game-level* `primary_mission_id` (not the 11e per-player one) and omits `season_id`, `play_medium` and `edition` — so it cannot express the `COUNTED_GAMES` digital filter. Anything season-aware, edition-aware or digital-gated has to query the base tables instead; extend the view (it's a `CREATE OR REPLACE`) rather than working around it.

### Seed-data totals (current)

- **29 factions** (Adepta Sororitas through World Eaters). `FACTION_HOMES` and
  `FACTION_COLOURS` in `warmap.js` — and the server mirror in
  `api/lib/faction-anchors.js` — carry the **same 29 keys**, and all three must
  stay in step. The map tables are append-only, so it's fine for them to run
  ahead of the seed; a seeded faction with **no** map entry is the failure case
  (it falls back to the centre of the canvas). `FACTION_GLYPH` is the exception:
  it's allowed to be partial and only feeds the legend. It currently covers 28
  of the 29 — every faction except Salamanders, which falls back to `•`.
- All current 10e detachments per codex
- 2 **10e** mission packs with full primaries / deployments / rules / secondaries / challengers (Pariah Nexus, Leviathan), plus stub names for Tempest of War / Crusade / Open Play / Other
- 1 **11e** pack, `2026 - 2027 Chapter Approved`: 18 secondaries, 25 primary
  missions (the 5x5 Force Disposition matrix) and the 3 matched-play terrain
  layouts. No challenger cards — 11e dropped them.

When the user adds a new faction or mission pack, see "How to add things" below.

---

## Permission model

| Action | Anon | User | Admin | Enforced where |
|---|---|---|---|---|
| Log in | ✓ | ✓ | ✓ | `POST /auth/login` (rate-limited) |
| View games / stats / war map / player profiles / photos | ✓ | ✓ | ✓ | **Nothing** — `games.js`, `stats.js`, `warmap.js`, `reference.js`, `events.js`, `GET /seasons` and `GET /games/:id/images` have no auth gate. Reads are public by design; `app.js` renders every non-flagged route for `state.user === null` |
| Create / edit games | – | ✓ | ✓ | `requireAuth` inline on `POST /games` + `PUT /games/:id`; client-side, the `/games/new` and `/games/:id/edit` routes carry `requireAuth: true` and the "Record Game" nav link only renders with a session |
| Start a live game | – | ✓ | ✓ | `requireAuth` on `POST /drafts`; the `/play` and `/play/:id` client routes carry `requireAuth: true` and the **New Game** nav link only renders with a session |
| List live games | ✓ | ✓ | ✓ | `GET /drafts` is public and returns **everyone's** in-progress games, yours first. Each row carries `owner_name` so you can see whose game it is |
| Watch a live game | ✓ | ✓ | ✓ | `GET /drafts/:id` is public. A viewer with no seat is a **spectator**: `viewerSeat: null`, the client renders read-only and follows the owner's round over SSE. `share_token` is echoed only to the owner — it is the credential for *claiming the second seat*, not for reading. Note the **client** routes `/play` and `/play/:id` still carry `requireAuth: true`, so in practice a spectator is a signed-in user with no seat; the API being public is what makes a share link work without one |
| Edit a live game | – | **scoped** | **scoped** | `PATCH /drafts/:id`. The **owner may patch anything**. An invited **opponent may send only** `{ patch: { players: { "1": … } } }` — any other top-level key, a `"0"` seat, or a `currentStep` is 403. So the opponent scores their own side; they can't rewrite your scores or move the game on. Seat indexes are bounded to 0–1 — see `docs/SECURITY.md` |
| Invite / uninvite an opponent, submit a live game | – | owner only | owner only | `POST`+`DELETE /drafts/:id/invite`, `POST /drafts/:id/submit`. Admin is **not** a bypass on these — they check `owner_user_id`, not `role` |
| Delete a live game | – | own only | **any** | `DELETE /drafts/:id` — owner, or any admin clearing out an abandoned game |
| Join a live game as the opponent | – | ✓ + token | ✓ + token | `POST /drafts/:id/join` with the share `token`. 409 once someone else has the seat |
| Upload / delete a mid-game photo | – | seat only | seat only | `POST`+`GET /drafts/:id/images` for either seat; `DELETE` for the uploader **or** the draft owner |
| Edit own profile (army_name, photo prompt, password) | – | ✓ | ✓ | `PATCH /auth/me` + `POST /auth/change-password`; the "My Profile" link in the header session row routes to `/profile` |
| Hide game from stats | – | – | ✓ | `requireAdmin` on `PATCH /admin/games/:id/visibility`; the **Hide** button in `game-detail.js` is conditionally rendered for admins only |
| Delete a game | – | – | ✓ | `requireAdmin` on `DELETE /admin/games/:id`; admin-only red **Delete** button on game-detail with `confirmModal` confirmation. **Recoverable** — it archives into `deleted_items` |
| Restore a deleted game / live game | – | – | ✓ | `requireAdmin` on `POST /admin/deleted/:id/restore`; Admin → Deleted Items panel |
| Permanently erase a deleted item | – | – | ✓ | `requireAdmin` on `DELETE /admin/deleted/:id`. **The only action in the app that destroys data** — and the only one that unlinks photo bytes |
| Manage users | – | – | ✓ | `requireAdmin` on `/admin/users*`; the **Admin** nav link in `app.js` only renders if `state.user.role === 'admin'` |
| Manage seasons (start new) | – | – | ✓ | `requireAdmin` on `POST /seasons`; lives in the Admin → Seasons panel |
| Promote guests to accounts | – | – | ✓ | `requireAdmin` on `/admin/guests/preview` + `POST /admin/promote-guests`; Admin → Guest Accounts panel |
| View rankings / matchmaker | – | – | ✓ | `requireAdmin` on all `/ratings/*`; the **Rankings** nav link + `/rankings` route render only for admins. **Private by spec** — players can't see their own rating |
| View audit log | – | – | ✓ | `requireAdmin` on `GET /admin/audit`; rendered in the Admin → Audit Log panel |
| Subscribe to live updates | ✓ | ✓ | ✓ | **Nothing** — `GET /events` imports no guard. The subscriber records `req.session?.userId` when there is one, but anonymous viewers get the stream too |
| Change own password | – | ✓ | ✓ | `POST /auth/change-password` |
| Upload a game photo | – | ✓ | ✓ | `requireAuth` on `POST /games/:id/images`; set Cover / Map via `PATCH` |
| Delete a game photo | – | own only | ✓ | `DELETE /games/:id/images/:imageId` — uploader **or** admin; unlike games, a photo is just an attachment |

Server enforcement is the source of truth; client gating is a UX convenience only.
