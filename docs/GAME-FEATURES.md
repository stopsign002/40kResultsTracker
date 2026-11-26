# Game features: army lists, secondaries, clock, detachments, cards, terrain, photos, rankings

`game_players.army_list_code` and the games-list free-text search over it both
predate this; what was missing was **entry and display**. `live-game.js` and
`game-form.js` now decode on blur, and `game-detail.js` renders the result in a
collapsible `<details>` block.

YAAB share codes are `YAAB1:<base64url(deflate-raw(JSON))>`. Decoding is ~30
lines with **zero dependencies** — native `DecompressionStream('deflate-raw')`
plus `atob`. It handles v2 compact tuples
(`[unitId, count, selectedPts?, [[enhName, enhPts]]?, [entryId, parentEntryId]?, wargear?]`),
pre-v2 full-army codes, a raw JSON paste, and a YAAB share **URL** (`?a=…`).

- Unit ids are 40kdc slugs, so de-slugging gives a readable name **without**
  pulling in yaab's 10MB `dc-bundle.js`. A few come out slightly off ("Arco
  Flagellants" vs "Arco-flagellants") — that's the accepted price of not
  shipping the bundle, not a bug to fix by adding a dependency.
- What gets **stored** is the readable rendering with the original code on the
  last line, so the list stays searchable in `/games?q=` *and* re-openable in
  YAAB.
- Anything undecodable is stored **exactly as pasted** — never dropped. A
  hand-typed list is a perfectly good army list.
- The `YAAB1:` format is a **frozen contract on yaab's side** (its
  `app/CLAUDE.md` says so, because bookmarked share URLs depend on it), so
  decoding it here is safe rather than a hostage to their next refactor.

---

## Fixed vs Tactical secondaries

11e secondary missions are played one of two ways, and **the choice is made per
player, in secret, at setup** (step 6: after the mission, disposition, layout and
attacker/defender are all known, before deployment). One army can run Fixed while
the other runs Tactical, which is why `secondary_mode` sits on `game_players` and
not on `games`.

- **Tactical** — draw, score once, discard. The existing model.
- **Fixed** — pick **two** cards up front. They sit face-up, **cannot be
  discarded, and are active all battle**, so each can score in *every* battle
  round it is met.

### Only four of the eighteen may be taken Fixed

A Grievous Blow, Assassination, Bring it Down, Engage on All Fronts. They are
**not** removed from the Tactical deck — it is the same card with two scoring
blocks, paying less per trigger in Fixed (uncapped, because it fires every round)
and more in Tactical (immediately flattened by a cap into a one-shot).

**That set is derived from the card data, never hard-coded.** GW's own deck
marks it: `scoringType` is `fixed`/`tactical` on a dual-mode card and `standard`
on one that scores the same either way. `build-mission-cards.py` stamps
`fixed: true` from that and **refuses to write unless exactly four come out**
(`EXPECT_FIXED_OPTIONS`), so GW widening the pool is a rebuild rather than a code
change — and a unit test pins the four names against the committed asset.

### Why it is a mode on the seat, not extra card rows

10e Pariah Nexus seeded four **duplicate rows with a `(Fixed)` name suffix**.
Those rows are still in `seed.sql` and **no recorded game has ever used one**.
Don't copy that pattern:

- `secondary_cards` has `UNIQUE (mission_pack_id, name)` — the same card cannot
  exist twice in one pack.
- `findCardId` matches on name with a bare `LIMIT 1` and no `card_type`, so a
  duplicate would resolve nondeterministically.
- `mission-cards.js` looks rules text up **by name**, so a suffixed row could
  only ever render "no rules text on file".
- `zz-residue.test.js` asserts the 11e pack holds **exactly 18** rows.

### One row per scoring round

This is the part that surprises. A Fixed mission is never discarded, so it
holds **one `player_secondaries` row per round it scored**, all sharing a card
name. There is no uniqueness constraint on `(game_player_id, card_id)`, so the
existing table takes it as-is, and `computeFinalScores` already derives each
round's secondary figure by filtering on `roundNumber` — the per-round breakdown
keeps working with no scoring change at all.

- **A card chosen but never scored survives as a lone row** with
  `round_number = NULL`, which is the same "recorded but never scored" shape 11e
  already had. `setFixedScore()` (present in both `live-game.js` and
  `game-form.js`) consumes that placeholder on the first score and re-creates it
  if every round is cleared back to zero — **zeroing a card must not un-choose
  the mission**.
- `drawn_round` is always NULL for a Fixed mission. It was chosen, not drawn.

### The 20 VP cap is PER CARD

`fixedSecondaryMissionCapLimit` in the pack: a maximum of 20 VP from **each**
Fixed card over the battle, not 20 shared between them. Two cards therefore
ceiling at 40, still under the 45 game / 15 per-round secondary caps, which apply
to both modes alike.

Like every other ceiling here it is an **input** limit — enforced where a number
is entered, never as a clamp inside `calcTotal` / `computeFinalScores`. Clamping
in the scoring maths would silently rewrite the total of an already-recorded game
the next time someone saved it (the same rule that shaped the score-detail ladder
and the per-round caps). Both entry surfaces take
`min(secondaryRoundHeadroom(...), fixedCardHeadroom(...))`, and both pass the
entry being edited as `exclude` — without it, re-saving a card at its own number
ratchets the value down a little every time.

### Where it shows up

| Surface | What it does |
|---|---|
| Live tracker Setup | Tactical/Fixed toggle per seat, then a Choose/✓ list of the four. Switching mode confirms first — it clears that seat's cards, because a drawn hand means nothing in Fixed and vice versa |
| Live tracker round screen | `buildSecondaries` branches: Fixed shows the chosen missions with a Score/Edit + Clear per round and a running `x / 20 this battle` |
| `/games/new` + edit | A Secondaries dropdown per player, then a **card × R1–R5 grid** with a per-card total. Card-major like the Tactical deck, but with five VP cells instead of one |
| Game detail | Heading says Tactical or Fixed; Fixed hides the Drawn column (there is no draw) and groups by card, then round |
| Mission card reader | `renderCardBody(card, kind, { mode })` shows **only the relevant half** of a dual-mode card, and hides a `WHEN DRAWN` clause in Fixed mode — it is dead text there. Engage on All Fronts uses that same field to define "presence", which applies in both modes, so the filter is anchored on the literal words |
| `/stats/secondary-averages` | Counts one pick per (seat, card) for a Fixed seat instead of one per row, or a card taken once and scored three times would report as three picks averaging a third of what it earned. Tactical is byte-identical to before |

Not enforced anywhere: **picking other than two**. The app records games that
already happened, and refusing the third tap is how you lose the first two — the
UI says "Pick 1 more" or "That is 3 — the rules allow 2" and stores what you tell
it.

---

## Chess-clock timing

Optional, and granular only if you want it. `game_players.time_seconds` is the
player total; `game_rounds.time_seconds` is the optional per-round breakdown.

- **`resolvePlayerTimes()`** in `lib/game-scoring.js` (called from both write
  paths) applies the same rule as the secondary card/round-total split: **if any
  round carries a time, the player total is their sum**; otherwise the typed
  total stands alone. The headline and the breakdown therefore can never
  disagree. Junk, negatives and blanks resolve to `null` — an unclocked game is
  *untimed*, not a 0-second game, so don't let it become 0 or averages will lie.
- The form's Total Time box goes **read-only and derived** as soon as one round
  is clocked, mirroring the server rule in the UI.
- **`game_players.time_is_manual` is the opt-out from that derivation**, and it
  exists because the rule above had no escape hatch. The live tracker clocks
  **every** round, so a tracked game arrived permanently derived: the total was
  read-only on screen *and* recomputed from the sum on every save, which meant
  the only way to correct a runaway clock was to hand-edit five round splits
  until they happened to add up. With the flag set, the typed total outranks the
  rounds and they stay on the record as whatever the timer actually saw.
  - **A manual flag with an unusable total falls back to the derived rule** and
    clears itself, so the flag can never strand a game untimed.
  - The form's Total Time box carries an **Edit** button whenever any round is
    clocked (flip to hand-set, seeded with the current sum) and **Use round
    times** to go back. `refreshTotals()` must keep skipping a manual total, or
    typing a round time would silently overwrite the number you set.
  - Game detail shows the manual total in the ⏱ pill with a `title` saying what
    the round clocks sum to — two numbers on screen that don't add up need to
    say why.
  - This also unsticks the `final` score-mode trap: that mode hides the rounds
    table but keeps `r.timeSeconds`; the total must not be derived from times
    you cannot see or edit.
- **The live tracker writes the per-round split directly.** Its running clock
  banks seconds into the current round as they elapse, so a tracked game arrives
  fully clocked and the derived total falls out of the existing rule — no new
  code on the display side. It has **no manual-total control of its own**: fix a
  round in-wizard with the Chess clock reading field, or set the total by hand
  after submit from `/games/:id/edit`.
- **A physical chess clock on "time up" is entered as a READING, not a
  duration.** Such a clock is never reset between rounds — it keeps counting
  while that player takes their turn — so what it shows at the end of round N is
  the player's *cumulative* time. The tracker's "Chess clock reading" field
  therefore takes the number off the device and derives the round as the
  difference against everything banked before it
  (`roundTimeFromClock(p, n, seconds)` in `game-rules.js`; the running total is
  `cumulativeTimeThrough(p, n - 1)`).
  **Nothing downstream learns about clock readings** — the subtraction happens
  at the point of entry and what gets stored is still `game_rounds.time_seconds`
  per round. That also gives a free consistency property, pinned by a test:
  because `resolvePlayerTimes` makes the player total the sum of the rounds, the
  final clock reading and `game_players.time_seconds` are the same number.
  Two details that are not incidental:
  - **The field displays the reading, not the round.** You are copying a number
    off a device sitting in front of you, and being able to compare the two at a
    glance is the whole point. The derived round duration shows underneath.
  - **A reading that goes backwards is refused, not stored.** A count-up clock
    cannot read less than it did last round, so that is a typo;
    `roundTimeFromClock` returns `null` and the field says what the clock stood
    at, rather than recording a negative round or silently zeroing it. Reading
    *exactly* the previous total is allowed — that's a 0-second round, which is
    a real thing when someone passes.
  - An **unclocked round counts as zero** rather than breaking the chain, so
    forgetting to note round 2 doesn't make round 3 unenterable.
  The app's own stopwatch is unchanged and still there; both write the same
  field, because people time games both ways.
- **Entry format** (`parseDuration()` in `app/js/game-rules.js`): `m:ss`, `h:mm:ss`, or
  a bare number meaning **minutes** (`90` → 1:30:00, `7.5` → 7:30). Rejects
  `12:99` and other nonsense rather than coercing. `fmtDuration()` in
  `components.js` renders it back as `m:ss` / `h:mm:ss`.

---

## Detachments (multi-valued since 11e)

11e lets a player field more than one detachment, so `player_detachments` is the
source of truth — one row per (game_player, detachment), `sort_order` preserving
entry order.

- **`game_players.detachment_name` is now DERIVED**: the names joined with
  `', '`. It's kept so the game list, detail view and any older query keep
  working unchanged. Never write it directly — `joinDetachments()` in
  `lib/game-write.js` computes it from the same list that populates the child
  table, and `detachmentList()` trims, drops blanks and de-duplicates
  case-insensitively first. Both write paths (`POST /games`, draft submit) go
  through `createGame`, so neither can skip it.
- **Anything analytical reads the child table, not the joined string.** Both
  `/reference/factions/:id/detachments` (autocomplete) and
  `/stats/detachment-winrates` were repointed — otherwise a player who fielded
  two detachments would suggest `"A, B"` as if it were a single detachment, and
  would form its own bogus win-rate bucket. Post-change, a two-detachment player
  counts once under **each**, so that stat's `games` column can exceed the
  faction's game count. That's inherent to a multi-valued dimension.
- **Back-compat**: a payload with no `detachments` array falls back to the
  legacy `detachmentName` string, so an old client still saves correctly.
  `seed.sql` backfills one child row per historical `detachment_name`.

### The library is a real table now, and admin-editable

A detachment typed into a game is **promoted into `detachments`** on save —
`promoteDetachments(client, factionId, names)` in `lib/game-write.js`, called
from `insertPlayerChildren`, so all three write paths (`POST /games`,
`PUT /games/:id`, draft submit) get it. Matching is case-insensitive, because
`UNIQUE (faction_id, name)` is not: without the `LOWER()` guard "gladius task
force" would sit next to "Gladius Task Force" as a separate library row.

Before this, a typed detachment existed **only** as free text in
`player_detachments`, and the suggestion list was inferred by UNIONing those
names into `/reference/factions/:id/detachments`. That mostly worked, but the
library was a side effect of game history rather than a thing anyone owned:
deleting the game deleted the suggestion, and a typo was permanent and
uncorrectable except by editing every game that carried it.

- **The UNION in `reference.js` stays.** It is what still surfaces names
  recorded before promotion existed, on installs that haven't run the backfill.
- **`seed.sql` backfills** every historical name into the library, idempotently
  (it found 6 on this box; 170 → 176 rows).
- **Admin → Detachments** (`/admin/detachments*`, `buildDetachmentsPanel` in
  `views/admin.js`) is where a mistake gets fixed. Rename rewrites the library
  **and** every `player_detachments` row for that faction, de-duplicates a seat
  that ended up holding both spellings, and recomputes the derived
  `game_players.detachment_name`. Renaming onto an existing name is therefore a
  merge — that's the intended tool for two spellings of one detachment.
  Delete refuses (409 `in_use`) while games still reference the name, because
  deleting the library row alone would leave the UNION resurrecting it.

**Why this is allowed here when secondary cards are match-only.** `docs/SECURITY.md` records the opposite decision for `secondary_cards`: an unrecognised
card name auto-inserted into a *shared mission pack*, where one person's typo
reached everyone's draw picker with **no way to remove it**. The difference is
the last clause. Detachments were already shared through the UNION, so
promotion changes durability rather than exposure — and it ships with the
admin UI that the card case lacked. Don't read this as licence to re-open
auto-insert for cards.

**The trap it re-armed.** The integration fixtures save games carrying
`ZZ `-prefixed detachment names, so promotion put three of them into a real
faction's shared library on the first run — with the suite green, because
`cleanup()` and `assertNoResidue()` only knew about the mission-pack tables.
Both now sweep and assert `detachments` too. **Any new table the server writes
on a user's behalf needs the same two lines**; see `docs/TESTING.md`.

---

## Mission card rules text (`app/js/mission-cards.js`)

The 11e deck as readable prose, so a game can be played off the app when the
physical cards aren't on the table. Tap a secondary's name anywhere it appears —
the live tracker's hand, the draw picker, `/games/new`'s deck rows, game
detail — and its card opens. Same for a player's primary mission. The live
tracker's header also carries a 📖 button that opens the **whole deck**, and
that one is available to spectators too: reading is not an edit.

### Where the data comes from

`app/data/mission-cards-11e.json` — a **committed static asset**, not a DB
table and not a runtime fetch from anyone else's server. Built by
`scripts/build-mission-cards.py` from
`game-datacards/datasources` → `11th/gdc/missions/chapter_approved_2026_2027.json`,
which is the **same repo and the same GW-app APK extraction** the sister yaab
site already trusts for faction datasheets — just a different file. Upstream is
~500KB because every string carries eight translations; the script keeps English
only and drops the app-runtime plumbing (uuids, input widget types,
scorable-period lists, layout presets), landing at ~51KB.

- `python3 scripts/build-mission-cards.py` rewrites the asset.
  `--check` rebuilds into memory and exits non-zero if the committed file has
  drifted from upstream, without writing. `--from-file` skips the download.
- It **refuses to write** unless it sees exactly 25 primaries and 18
  secondaries, each with at least one scoring objective — a silently truncated
  scrape is the failure mode worth catching, not a crash.
- Verified at build time against this box's data: all 18 seeded secondary names
  and all 25 primary names resolve, and the client's `PRIMARY_MATRIX` agrees
  with GDC's 25 disposition pairings cell for cell.

### Two things not to "fix"

- **Lookup is by name, case- and punctuation-insensitively** (`foldName`). GDC
  title-cases every word ("Bring It Down", "Burden Of Trust", "Engage On All
  Fronts") where `seed.sql` follows GW's own casing ("Bring it Down"). Don't
  rename either side to make an exact match work — `seed.sql` carries a guarded
  rename *to* GW casing specifically so existing `card_id`s survive, and the
  denormalised `player_secondaries.card_name` on recorded games goes with it.
- **Card prose is rendered as DOM nodes, never `innerHTML`.** The source marks
  keywords with `**…**`; `richText()` splits on the marker and emits real text
  nodes and `<strong>` elements, so card text cannot inject markup.

The asset is fetched **lazily on first tap** and cached in module scope —
nobody browsing the games list needs 51KB of mission prose. Caddy's `@nocache`
matcher covers `*.html *.js *.css`, not `.json`, so the fetch passes
`cache: 'no-cache'` itself to force revalidation. 10e cards are deliberately
**not** linked in game detail: the 11e deck can't answer for Pariah Nexus, and
an affordance that can only say "no rules text on file" is worse than none.

---

## Terrain layouts

GW publishes **three recommended terrain layouts per 11e matched-play mission**,
so the 11e map field is a two-part control: **Matched Play Maps** (Layout A / B
/ C) or **Custom** (free text for your own table).

- **Stored in the existing `deployment_map` slot**, not a new column — `Layout
  A` is just a `deployment_maps` row for the pack. That's why the games-list
  Deployment filter, `/stats/faction-deployment-breakdown` and the detail view
  all kept working without changes. 10e still shows the plain combo box.
- Which mode is selected is remembered on the draft (`draft.mapMode`) rather
  than re-derived from the stored name each render — otherwise picking Custom
  and not yet typing would snap straight back to Matched Play.
- **A terrain picture belongs to ONE game.** The table is dressed for that
  game; two games on "Layout B" are two different boards. So the shot is one of
  the game's own photos, flagged `game_images.is_map`, and there is no
  per-layout picture — `deployment_maps` carries a name and nothing else. There
  is no per-layout picture, no `mapRouter` (`POST`/`DELETE /maps/:id/image`) and no
  shared-picture fallback in the games list; a `DROP COLUMN IF EXISTS` migration
  removes the old columns. Files already under `UPLOAD_DIR/maps/` are **left on disk**
  unreferenced rather than unlinked. Don't reintroduce a shared picture.
- **These are deliberately user-supplied.** GW's own layout diagrams are
  copyrighted, so the app neither ships nor fetches them — you photograph your
  table or draw your own. Don't "helpfully" scrape them in later.

---

## Photo viewer + hover preview

- **`app/js/lightbox.js`** — `openLightbox({ items, startIndex, thumbFor })`.
  Opens with a **FLIP** zoom out of the clicked thumbnail: the image is laid out
  at its final size, then transformed back onto the thumbnail's rect and
  released. Only `transform`/`opacity` are animated — they're the two properties
  the compositor handles without re-running layout, which is the difference
  between smooth and janky on a phone. `thumbFor(index)` is re-queried on close
  so it zooms back into whichever photo you cycled to, not the one you opened.
  The thumbnail is `object-fit: cover` and the full image `contain`, so a
  uniform scale can't match both edges — it scales to cover and fades over the
  difference rather than attempting a true crop morph.
- Cycling (arrows / chevrons / horizontal swipe) uses a short directional slide,
  **not** the zoom — the zoom means "this came from that tile". Swipe-down
  closes. Esc closes, neighbours are preloaded, body scroll is locked, focus is
  restored on close, and `prefers-reduced-motion` skips the animation.
- **Hover preview** (`games-list.js`) — enlarged copy of the row thumbnail after
  a 130ms delay. It grows until it hits whichever viewport dimension runs out
  first, less a 28px cushion, so a panorama is bounded by width and a portrait
  shot by height. It sits beside the row when there's room and **centres** when
  there isn't — at near-fullscreen there is no "beside" left. It shows the cached small
  thumb immediately and swaps in the full-resolution file once that loads, so a
  large preview isn't just a blown-up 400px thumbnail and the big file is only
  fetched when someone actually lingers. Rows can carry **two** thumbnails —
  the game's cover photo and its own terrain shot. It is appended to `<body>`, **not** the row: `.panel` is
  `overflow: hidden`, so anything scaled up inside the table gets clipped at the
  panel edge. It prefers to sit right of the row, then left, then centred,
  clamped into the cushion either way, and is gated behind
  `(hover: hover) and (pointer: fine)` so a tap on touch doesn't strand one
  on screen. Hidden on scroll/resize, since it's anchored to a rect.
- **Preview teardown is not just `mouseleave`.** The row can be destroyed under
  the cursor — clicking it navigates into the game and tears the table down, and
  a live SSE update rebuilds it — and no `mouseleave` fires when that happens,
  which left the preview stranded over the next screen with no way to dismiss it
  (it's `pointer-events: none`). `hidePreview()` is therefore also wired to
  `pointerdown` (capture), `hashchange`, and the top of `refresh()`. Add new
  teardown paths there rather than assuming the pointer will leave politely.
- **Clicking a row thumbnail opens the photo viewer, not the game.** The tiles
  are `<button class="list-thumb-wrap">` that `stopPropagation()` on the row's
  navigate handler. The list row only carries the cover + map thumbs, so
  `openRowGallery()` fetches `GET /games/:id/images` on click and opens the
  lightbox at the photo you clicked, with the rest cyclable. Both tiles land in
  the same set — the terrain shot is just the game photo tagged MAP.

---

## Game photos

Bytes on disk, metadata in Postgres. Deliberately **not** bytea: a nightly
`pg_dumpall` shouldn't carry multi-MB blobs.

- **Where** — `UPLOAD_DIR` (`/data/uploads` in the container) is bind-mounted
  from `~/sites/sites/40kResultsTracker/uploads`. That path is the project root,
  **not** `app/`, so uploads stay out of git and out of the SPA's `try_files`
  fallback. Caddy serves them read-only at `/uploads/<game_id>/<file>` with a
  1-year immutable cache header (filenames are UUIDs, so they never collide).
  The Node process is not in the read path. Mid-game photos from the live
  tracker sit under `UPLOAD_DIR/drafts/<draft_id>/` (served at
  `/uploads/drafts/<draft_id>/<file>`) until submit renames them into the new
  game's folder.
- **Body limits — the sharp edge.** `server.js` applies
  `express.json({ limit: '256kb' })` app-wide, and it runs **before** the
  routers, so a route-level parser with a bigger limit is dead code: the global
  one 413s the request first. The upload paths are therefore explicitly skipped
  by the global parser (`IMAGE_UPLOAD_PATH`) and parse themselves at 12mb in
  `routes/images.js` and `routes/drafts.js`. This shipped broken once — every real photo failed with
  "request entity too large" while the tests passed, because the test fixture
  was a 352-byte JPEG. **Any size-limit test needs a realistically-sized
  payload.** Every other route stays at 256kb. Full detail in pitfall #11.
- **Zip uploads** — Google Photos hands you a `.zip` when you download more than
  one picture, so `app/js/zip.js` unpacks it client-side and feeds each image
  into the same `shrink()` pipeline. **No library**: the browser's
  `DecompressionStream('deflate-raw')` does the inflating. It handles STORED and
  DEFLATE entries in a classic (non-Zip64) archive, finds the end-of-central-
  directory by scanning backwards (it moves when the archive has a trailing
  comment), reads the data offset from the **local** header rather than the
  central directory (their name/extra lengths can differ), and skips
  directories, `__MACOSX/`, dot-files and non-images. An unsupported entry is
  skipped rather than failing the batch. Zips are expanded before the upload
  loop starts so progress reads "3 of 12", not "1 of 1".
- **Resizing happens in the browser** (`shrink()` in `app/js/images.js`, shared
  by game photos, layout pictures, zip batches and mid-game draft photos): a
  ~2048px full and a ~400px thumb, both JPEG q0.82, posted as base64 data URLs.
  That keeps `sharp`/imagemagick out of the image and means a 12MP phone photo
  never crosses the wire at full size. `createImageBitmap(file, {
  imageOrientation: 'from-image' })` is load-bearing — without it, portrait
  phone photos come out sideways once re-encoded through a canvas.
- **Cover photo** — `is_thumbnail` picks the one shown in the games list, with a
  partial unique index enforcing at most one per game. The first upload becomes
  the cover automatically; deleting the cover promotes the oldest survivor.
- **Map photo** — `is_map` works the same way (own partial unique index) and
  marks the shot of the terrain **this game** was played on. The two flags are
  independent, so one photo can be both. It is set from the Photos panel's Map
  button, from game detail's Terrain Layout panel (which uploads with
  `isMap: true` — `POST /games/:id/images` accepts the flag, inserting unflagged
  and setting it afterwards so the partial unique index can't reject the insert),
  or at source in the live tracker. The games list's second thumbnail is this
  photo and nothing else — there is no shared per-layout picture to fall back to.
  The live tracker can **set the flag at source**: its Setup step has a Terrain
  layout panel whose Take photo / Upload buttons post `isMap: true`, so the tag
  is carried by `relinkDraftImages` rather than toggled by hand on game detail
  afterwards. `game_draft_images` therefore carries its own `is_map` and its own
  partial unique index — one per draft, because two would collide on the game's
  index at relink and the loser would be dropped as a failed relink (a lost
  photo). Re-shooting the table demotes the previous shot rather than deleting
  it: it stays on the game, just untagged.
- **Round label** — no new column: it is just `game_images.caption`, the same
  field the live tracker writes at source (`Round N`, `End of round N`, N =
  1..5, or `Terrain layout`) and the same field `paint()` already reads to
  render the bottom-right `photo-badge is-round` on a finished game's photo
  tile. `game_draft_images.round_number` is not carried across by
  `relinkDraftImages` — only the caption survives relink, so the badge's data
  source has always been the caption, never a round column. On game detail,
  the Photos panel's actions row has a `select.photo-round` on its own
  full-width line under the Cover / Map / Delete buttons (the row wraps — a
  tile is ~180px on desktop, ~130px on a phone, and a fourth control in the
  same line clipped Delete off the tile), offering `Round 1`..`Round 5` and
  `End of round 1`..`End of round 5` (plus the current caption as an extra
  option if it's something else, e.g. `Terrain layout`, so it isn't clobbered
  by picking it). Choosing an option calls `gameImages.update` with that
  caption; the blank option clears it. Vocabulary is deliberately identical to
  the live tracker's so a photo tagged either way renders the same badge.
- **Deleting a game leaves its photo files exactly where they are.** Both
  `DELETE /admin/games/:id` and `DELETE /drafts/:id` archive into `deleted_items`
  and touch nothing on disk, because a restore that comes back with no pictures
  isn't a restore. The `game_images` / `game_draft_images` **rows** are captured
  into the archive payload and then cascade away with their parent. The one path
  that unlinks bytes is `DELETE /admin/deleted/:id` → `removeArchivedFiles()`,
  which calls `removeGameImageFiles(id)` (`routes/images.js`) for a game or `rm -r`s
  `UPLOAD_DIR/drafts/<id>/` for a draft — and skips even that if the id has been
  reused. See `docs/RECYCLE-BIN.md`.
- **Backups** — the nightly config tarball already archives `sites/sites`
  excluding `*/app`, so `uploads/` is captured. It's a *full* tarball every
  night, so if the photo library ever gets large, split it out into an
  incremental `rclone sync` instead.

---

## Player ranking internals (`/rankings`, admin-only)

A private MMR-style system, `requireAdmin`; **players cannot see their own rating by design**. Two interchangeable models (UI toggle / `?model=` param):

- **Whole-History** (`lib/whr.js`, **default**) — a global Bayesian Bradley-Terry fit over **all** games at once, so evidence propagates **both directions** (beating someone who later proves weak counts for less). A N(1500, 350²) prior regularises (undefeated ≠ ∞) and pins disconnected groups to a shared scale. Uncertainty = 1/√(Fisher info) → a zero-game player lands at RD 350, same scale as Glicko. **Recency-weighted**: `fitGlobal` takes a per-game weight `w`; `runWHR` sets it via time decay (`recencyWeight`, half-life `RECENCY_HALF_LIFE_DAYS` ≈ 6 months) so old games fade smoothly (less evidence → also higher RD). Tested in `test/whr.test.js`.
- **Glicko-2** (`lib/glicko2.js`) — the chess/Lichess system; **forward/causal**. A game's effect is locked to opponents' ratings *at that moment*; later results don't flow backward. Pure math pinned to Glickman's worked example in `test/glicko2.test.js` — don't "tidy" the volatility (Illinois) iteration. `decayRd(player, periods)` inflates RD by a fractional period count (elapsed-time decay).
- **`lib/ratings.js`** — `computeRatings({ marginOfVictory, model })` does the shared parse (usable games, connectivity via union-find, W/L/D, last-met) then dispatches to `runGlicko` (per-day forward batches; idle gaps inflate RD; one history point per day *played*) or `runWHR` (re-fit the whole graph at each game-date — a player's estimate can move on a day they *didn't* play, as the fit reshapes). Leaderboard RD also inflates from the last game to *today* (freshness). **Computed on the fly each request; no tables, no schema.** Tunables at top: `MOV_FULL`, `PERIOD_DAYS`, `RANK_FLOOR_K`, `RECENCY_HALF_LIFE_DAYS` (whole-history recency decay), display mapping, provisional thresholds.
- **Confidence floor (the ranking key)** — the board ranks and headlines by `displayFloor` = `displayRating(rating − RANK_FLOOR_K·rd)` (K=1.1), *not* the raw mean. So a 1-game player who beats the best sits **low** (high RD → low floor) and climbs as they prove it, instead of leaping to #2. The raw mean shows as "est", "±" is the confidence. Applies in both models.
- **Margin of victory** — direction from `result` (respects manual-winner / concession), magnitude from the score gap via `outcomeScore()` → a score in [0,1] (sums to 1 across the pair). UI toggle, default on.
- **Matchmaker** — `balancedPairings()` sorts present players by rating and pairs adjacent (min-total-gap on a line), returns up to 4 near-optimal configs for "reshuffle", a `bye` for odd counts, per-pair predicted win-% via `expectedScore()`. Close games, not best-vs-worst.
- **History chart** — `GET /ratings/history` returns each player's series `{x: date, y: floor}` — the line is the SAME confidence floor the leaderboard ranks by (so chart and board agree; no separate uncertainty band — the floor already *is* the conservative bound). Each line is **carried forward to today** at the current freshness-adjusted value, so it doesn't stop at the last game. The view plots them on one Chart.js **time axis** (daily points, month ticks — needs the vendored `chartjs-adapter-date-fns` in `index.html`); the y-axis auto-fits to the lines. Click a player (line, chip, or leaderboard name) to highlight: their line bolds, the rest dim.
- **Identity** — ratings key on `user_id`. Run **Admin → Guest Accounts → Promote guests** first so guests become accounts and get rated (see pitfall #8).
- **Digital vs physical (TTS)** — every competitive query (rankings, war map, all of `stats.js`) gates on the shared `COUNTED_GAMES` fragment from `lib/game-filter.js` (drop-in where the games table is aliased `g`), instead of the bare `hidden_from_stats = FALSE`. It **includes** digital (Tabletop Simulator) games by default; set `INCLUDE_DIGITAL_IN_STATS=false` in `.env` + restart to exclude them from all those surfaces at once. With the flag on, `COUNTED_GAMES === 'g.hidden_from_stats = FALSE'` exactly (byte-identical SQL → zero behaviour change). The games **browser** (`/games` list) is never gated — you can still see/filter digital games (`?playMedium=`). Per-game medium lives in `games.play_medium`.

To change behaviour, the tunables in `ratings.js` are the dial; the math in `glicko2.js` / `whr.js` should stay put (both have tests).
