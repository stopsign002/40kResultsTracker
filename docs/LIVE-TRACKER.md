# Live game tracker

The wizard you drive **during** a game: Setup → Round 1..5 → Summary, on a
phone, autosaving continuously, finished by one **Submit** that files a normal
game. **11e only** — it hard-codes `edition: '11'` on submit. `/games/new` is
untouched and remains the path for a game that's already over, and the only path
for a 10e game.

Two routes: `#/play` lists in-progress games, `#/play/:id` is the wizard. Both
client routes carry `requireAuth: true`. The **API** behind them is public
(`GET /drafts`, `GET /drafts/:id`, `GET /drafts/:id/images`) — that asymmetry is
deliberate and is what makes a share link work; see "Spectating" below.

**Scores on a round screen are "as of the end of that round"**: the
topbar scoreline, each seat's total and the pri/sec split all go through
`seatTotal()` / `splitLabel()`, which feed `calcTotal` a
`playerThroughRound(p, n)` copy — rounds 1..n plus only the cards whose
`roundNumber` (the round scored) is ≤ n. Setup and Summary show the full game;
the `#/play` list row shows the current total. Never patch `calcTotal(p)` in
directly on a round screen — that would show today's total when stepping back to round 2. Photo tiles are `<button class="lg-photo">`
opening the shared `lightbox.js` viewer over that panel's set (`photoTiles()`).

### The draft lifecycle

```
POST /drafts            → game_drafts row (payload = the posted body verbatim,
                          current_step 'setup', rev 0, a fresh share_token)
  ↕ PATCH /drafts/:id   → read-merge-write, rev++, broadcast draft.updated
                          (first move off 'setup' also fires notifyGameStarted)
  ↕ POST  /drafts/:id/images   → UPLOAD_DIR/drafts/<id>/
POST /drafts/:id/submit → createGame() → games row; photos moved; submitted_at stamped
DELETE /drafts/:id      → archived into deleted_items (photos left on disk)
```

**A draft is not a game, structurally.** It lives in `game_drafts` /
`game_draft_images` and touches nothing in `games` until submit. That's the
invariant to protect (see the invariants table): `games.points_limit` and
`created_by_user_id` are `NOT NULL` and `game_players` requires a name, so a
half-played game *cannot* be expressed as a `games` row even if you wanted it
to. Nothing in the draft path touches `COUNTED_GAMES`, `v_game_player_stats`,
`stats.js`, `warmap.js` or `ratings.js`, so an in-progress game is incapable of
leaking into the games list, the stats, the war map or the rankings. Discarding
a draft therefore costs nothing downstream.

`game_drafts.payload` is **exactly** the camelCase shape `serializeDraft()`
produces in `game-form.js`. That's deliberate: submit is a straight hand-off
into the same pipeline `POST /games` uses, with no translation layer to drift.

### `PATCH /drafts/:id` — the autosave endpoint

Body: `{ baseRev, clientId, patch, currentStep }` → `{ rev, stale }`. The whole
handler runs inside `withTx` around `SELECT … FOR UPDATE`, so two phones
serialise rather than interleaving a lost update. `stale` is advisory — it just
tells the client its `baseRev` wasn't the row's current `rev`, i.e. someone else
wrote in between.

**Merge rules** (`mergeDraftPatch` in `lib/draft.js`, pinned by
`draft-merge.test.js`):

| Shape | Behaviour |
|---|---|
| plain object | merges key by key, recursively |
| array | **replaces wholesale** — arrays are never element-merged. That covers `rounds`, `secondaries`, `detachments` inside a seat |
| `null` | is a **value**, not a delete. There is no delete verb; writing `null` is how you clear a field |
| `patch.players` | the one asymmetry: an **object keyed by seat index** (`"0"` / `"1"`) that merges into the payload's players **array** by index. So one seat can be written without touching the other |

`mergeDraftPatch` does not validate key names at all — anything in the patch
lands in the payload. The gate is ownership, not schema.

**Ownership scoping** — the whole point of the two-phone mode:

- The **owner may patch anything**, including `currentStep`.
- An invited **opponent may send only** `{ patch: { players: { "1": … } } }`.
  Any other top-level key, a `"0"` seat, or a `currentStep` → **403**
  (`opponentSeatPatch` returns null unless the patch is exactly that shape).

So the opponent scores their own side — they can't move the game on, and can't
touch your numbers. 404 for a missing draft, 403 for a non-participant, 409 once
submitted.

### Spectating, and who follows whose round

`GET /drafts`, `GET /drafts/:id` and `GET /drafts/:id/images` are **public**, and
`GET /drafts` returns *everyone's* in-progress games (yours first) with
`owner_name`. A game nobody can find is a game nobody can watch. Writing is what's
gated; reading matches games/stats/the war map.

A viewer with no seat is a **spectator**: `viewerSeat: null`, `isSpectator` gates
`canEditSeat()` so every control renders disabled, `touch()` early-returns so
nothing is ever sent, and the footer becomes a `watchFooter()` with a "Watching"
pill.

Who moves when the owner hits Next:

| Viewer | Behaviour |
|---|---|
| Owner | drives; `canNavigate` true |
| Invited opponent | **is not dragged.** They may still be entering the round they just played, and having the screen yanked out mid-number is worse than being a round behind. They get a tappable `.lg-follow` chip in the header — `They're on Round 3 →` — and move when *they* choose |
| Spectator | auto-follows (`adoptRemote` sets `step = ownerStep`) — there is nothing they could be mid-typing |
| Admin | `canNavigate = isOwner \|\| isAdmin`, so the pips and the setup gear are live — enough to reach setup and delete someone's abandoned game. Admins still get **no** footer nav and no Submit; those check `isOwner` |

**`validateGameInput` deliberately does NOT gate PATCH.** It demands
`playedAt`, a truthy `pointsLimit` and two named players — a round-1 autosave
has none of that, and rejecting it would make the tracker unusable for the first
twenty minutes of every game. Validation happens once, at submit.

### Submit

`validateDraftSubmit` (in `lib/draft.js`) is the submit-time gate, with
player-facing messages ("set the date this game was played before finishing
it"). It checks only `playedAt`, `pointsLimit`, exactly 2 players and a name per
player; everything else passes through to `createGame` as-is.

It then calls `normalizeDraftRounds`, which is where the sharp edge is:

- A round with a **missing, out-of-range or duplicate** `roundNumber` is
  **dropped**, not clamped. Clamping a 6 to 5 would collide with the real round
  5 under `UNIQUE (game_player_id, round_number)` and re-create exactly the
  opaque 500 the sanitiser exists to prevent.
- Secondary `roundNumber` / `drawnRound` **are** clamped into 1–5 — they have no
  uniqueness constraint, so a clamp is lossless there.

The full pipeline:

```
{ ...payload, edition: '11' }
  → validateDraftSubmit          (400 with a human message)
  → resolvePlayerIdentities      (guest name → user_id, same as POST /games)
  → computeFinalScores(players, '11')
  → resolvePlayerTimes
  → withTx(createGame(client, body, owner_user_id))
  → audit → broadcast('game.saved') → notifyGameLogged
  → relinkDraftImages(draftId, gameId)
  → UPDATE game_drafts SET submitted_at = NOW(), submitted_game_id = <gameId>
```

`relinkDraftImages` `fs.rename`s each file from `UPLOAD_DIR/drafts/<draftId>/`
into `UPLOAD_DIR/<gameId>/` and writes the matching `game_images` row (first one
gets `is_thumbnail`, captions carried through). It is **best-effort per file**
and wrapped so a missing byte can never fail an already-created game — a photo
that doesn't move is a lost photo, not a lost game.

The draft row is **kept** after submit: `submitted_at` is stamped and
`submitted_game_id` points at the result. The partial indexes are
`WHERE submitted_at IS NULL`, so a retired draft costs nothing and drops out of
`GET /drafts` automatically.

**`submitted_at`, not `submitted_game_id`, is what "finished" means.** The
pointer is `ON DELETE SET NULL`, so hard-deleting the resulting game nulled it
and the draft *resurrected itself* in the live-games list weeks after it was
played. The timestamp is the lifecycle flag; the id is navigation only.

Submit is atomic: the whole check-then-insert runs inside `withTx` around a
`SELECT … FOR UPDATE`, like PATCH/join/invite. It has to be — reading the row
outside the transaction let two simultaneous taps both pass the
already-submitted check and create two games. The button disabling itself is a
UI convenience, not the guarantee. Pinned by an integration test that fires two
concurrent submits and asserts exactly one 200, one 409, one `games` row.

The other half of that story is the client: `flush()` resolves only once the
server actually has everything typed so far. It must not bail out while a PATCH
is in flight: tapping Submit straight after typing raced its own autosave
and submitted the *previous* payload — which is how a game with both names
filled in came back `player 2 still needs a name`.

### Live co-editing over SSE

Invite an opponent (`POST /drafts/:id/invite { userId }`) or send them the share
link (`#/play/<id>?token=<share_token>`, redeemed by `POST /drafts/:id/join`)
and they score their own seat from their own phone.

Every accepted PATCH broadcasts `draft.updated`, which `live.js` re-dispatches
on `document` as **`live:draft.updated`**. Two constraints, both load-bearing
(see pitfalls #10):

1. **`GET /events` is public and unfiltered**, so the event carries only
   `{ id, rev, by }` — never draft content. The receiving client re-reads
   through the auth-gated `GET /drafts/:id`.
2. **Clients ignore events whose `by` matches their own `clientId`** (a
   per-mount random 12-char id sent on every PATCH), then ignore any event whose
   `rev` isn't newer than what they hold. Without the first guard, the echo of
   your own write clobbers what you are currently typing.

When a remote change does arrive and a local save is still pending, `adoptRemote`
merges only the *other* seat rather than replacing the payload — your in-flight
edits survive. **Only spectators** additionally adopt the owner's `current_step`;
a seated opponent gets the follow chip instead (see "Spectating" above).

### Autosave and offline

- **localStorage mirror `tg40k:liveDraft:<id>` on EVERY mutation.** This is the
  difference from `game-form.js`, whose `tg40k:newGameDraft` only writes on a
  structural rerender — typing a whole game's scores there never touched
  storage. **The two keys must stay distinct** (invariant table) or `/games/new`'s
  "Restore unsaved game?" prompt starts offering half-played live games.
- Debounced **800ms** PATCH; immediate flush on step change, `visibilitychange`
  → hidden, and `pagehide`.
- Failure → exponential backoff (2s → 30s cap) and an offline indicator on
  `code: 'network'`.
- The mirror is **cleared once the server has the change**, so its presence on
  load means precisely "this device has edits the server never got" — that's the
  restore prompt's trigger, not a timestamp comparison.

### "A game just started" email

`notifyGameStarted(id)` in `routes/drafts.js` fires **once**, on the first PATCH
that moves a draft off `'setup'` into a round — not when the row is created.
Tapping "Start new game" makes a row immediately, and an email per abandoned tap
is noise. The mail carries both sides (name — faction — detachments) and a
`#/play/<id>` link, because the whole point is that someone can now follow along.

The once-only guard is a **claim-by-UPDATE**, not a read-then-write, so two
concurrent PATCHes can't both send:

```sql
UPDATE game_drafts SET started_notified_at = NOW()
 WHERE id = $1 AND started_notified_at IS NULL
RETURNING payload, owner_user_id
```

No row back means someone else already announced it. It's dispatched **after** the
response and wrapped in its own try/catch — a mail hiccup must never delay an
autosave. Like everything else in `lib/mail.js`, it no-ops without
`MAILER_URL` + `MAILER_TOKEN`.

### UX decisions worth not re-litigating

- **Secondaries are round-major here** (an in-hand list with Draw / Score /
  Discard) versus card-major in `game-form.js` (the whole deck as rows). **The
  stored shape is identical** — `drawn_round` and `round_number` were already
  independent nullable ints, so only the presentation inverts. A discard writes
  `round_number` = the round it left the hand, `score` 0, `was_discarded`, so
  game detail still reads back chronologically. A discarded card can be drawn
  again (nothing enforces uniqueness); a card in hand or already scored can't.
- **Remove (✕) is not Discard, and both have to exist.** Discard is a real game
  event and stays on the record — it writes the round the card left the hand.
  Remove splices the entry out of `p.secondaries` entirely, for the mis-tap in
  the draw picker: that card never happened. Recording a fat-fingered draw as a
  discard would put a card the player never held into the game's history, and
  the picker's `taken` set (which excludes discards, since a discarded card
  genuinely returns to the deck) would keep offering the *right* card as if it
  were still available. It sits on both in-hand and settled rows, behind a
  confirm — this is a phone during a game. `game-form.js` already had the
  equivalent: clearing a deck row's three inputs prunes the entry.
- **`/games/new` needed no delete affordance** for the same reason — its 11e
  layout is card-major, so "remove" is just emptying the row. The live tracker
  is the only surface where a card is a discrete object you added.
- **The 15-per-round caps are enforced where a number is ENTERED, not in the
  scoring maths.** 11e caps each half at 15 VP per battle round as well as 45
  per game. The primary stepper's ceiling is `E11_PRIMARY_ROUND_CAP` (it was an
  arbitrary 20), and scoring a secondary is offered only the headroom the round
  has left — `15 − sumSecondaryForRound(p, n)` — refusing outright at 0 and
  clamping with a toast rather than silently truncating. Both numbers come from
  the mission pack (`limits.primaryRound` / `limits.secondaryRound` in
  `app/data/mission-cards-11e.json`) and a unit test asserts they still match.
  **Do not "finish the job" by clamping per round inside `calcTotal` /
  `computeFinalScores`.** Those run on every save, including `PUT /games/:id`,
  so a per-round clamp there would silently rewrite the total of any
  already-recorded game the next time someone opened and saved it — the same
  hazard that shaped the score-detail ladder. A test pins the current
  behaviour: a game breaching 15 in one round still reports its raw total on
  both sides.
  **`/games/new` enforces the same two ceilings**, for 11e only. Its rounds
  table clamps primary and (in `rounds` mode) secondary on blur; its card-major
  11e deck is the harder case, because there the ceiling spans ROWS — two cards
  that both scored in round 3 share it, so a per-input `max` is necessary and
  nowhere near sufficient. Both surfaces therefore call the one shared
  `secondaryRoundHeadroom(p, roundNumber, exclude)` in `game-rules.js`. The
  `exclude` argument is load-bearing: without it, re-saving a card at its own
  current number would ratchet the value down a little every time. The form also
  re-clamps when a card's **scored round** moves, since dragging a card from
  round 2 to round 3 can breach round 3 without its own score changing at all.
  **10e is left on its old ceilings on purpose** — its packs score differently,
  and `/games/new` is the only path for a 10e game, so a wrong cap there would
  block a legitimate historical write-up with no way around it.
- **The live-games list shows a running score**, because the point of `#/play`
  as a tab is glancing at games in flight. `GET /drafts` computes it with the
  real `computeFinalScores` on a throwaway deep copy (it mutates), rather than a
  lighter sum written for the endpoint: a third scoring implementation is a
  third thing that can disagree, and the list disagreeing with the wizard is
  precisely the confusion this removes. An integration test asserts the listed
  score equals what submitting that draft files. The row **hides** the score
  while a game is in `setup` — `0 – 0` there reads as "losing badly" rather than
  "not started" — and the list follows `live:draft.updated` so the numbers move
  without a reload. No `by`/`clientId` filtering is needed here (unlike the
  wizard): nothing on this view is being typed into, so a re-read can't clobber
  anything.
- **`game_rounds.cp_remaining` had no UI anywhere** before this — it was plumbed
  server-side and never written. The wizard's ± stepper is its first consumer.
- **CP carries forward between rounds; primary VP does not.** `cp_remaining` is
  a running pool, not a per-round score, so opening round N with a blank box
  meant re-typing the carried figure before you could adjust it. `carriedCp(p, n)`
  finds the nearest earlier round with a **stored** figure, and the CP stepper's
  getter (`r.cpRemaining ?? carriedCp(p, n)`) shows it. **The carried value is a
  display default and is never written into the payload** — only a real edit
  stores anything. That one rule is what makes three separate things true at
  once: a round nobody typed into keeps `cpRemaining: null`, so paging through
  the wizard cannot dirty the draft and Submit files CP only for rounds that
  were actually entered; the number shown re-derives on every render, so
  correcting round 2 afterwards changes what round 3 offers; and
  `roundHasData()` can treat a stored `cpRemaining` as proof someone typed one.
  Seeding **into the record** instead (guarded on `cpRemaining == null`,
  on render, without `touch()`) looks equivalent and is not — the
  seeded value rode the next whole-payload PATCH out to the server, so merely
  opening round 3 lit its pip and filed a phantom CP, and once stored it was
  frozen against any later edit to round 2 (`40kResultsTracker#8`). It is a pure
  carry either way — the +1 CP a player gains each battle round is **not**
  auto-added, since the field records what you *had left*, not an income model.
  The Summary table shows an unrecorded round's carried figure **muted**
  (`cpCell()`), because the round screen offers that same number and a bare dash
  beside a played round reads as "they spent it all"; nothing muted is filed.
- **The chess clock banks seconds as they elapse** rather than computing from a
  start stamp, so a crash costs at most one autosave interval. It writes per-round
  `time_seconds`, and `resolvePlayerTimes()` already makes the player total the
  sum, so the existing chess-clock display on game detail lights up for free.
- **The 5 round pips in the sticky header are tap targets**, with a **settings
  gear (`.lg-pip-setup`) at the head of the strip** that jumps back to Setup.
  Jumping back to fix a number typed into the wrong round was an explicit user
  request; don't turn them back into a passive progress indicator. Both are
  disabled rather than hidden when `canNavigate` is false.
- **A pip reads "played" from the recorded data**, not from `n < currentRound`.
  `roundHasData(n)` asks whether either player has a primary score, a clocked
  time, a secondary drawn/scored in that round, or a stored `cpRemaining`. The
  round-number version marked rounds you skipped past as done, and blanked every
  pip the moment you stepped back to Setup. Nothing is stored unless it was typed, so a stored `cpRemaining` simply *is* data
  (comparing it to `carriedCp(p, n)` would misread real data when an earlier round is edited; see `40kResultsTracker#8`).
  From Setup, the forward button is labelled from the same source — `Round 4 →`
  when round 4 is the last one with data — so it returns you where you were
  rather than to round 1.
- **Two photo buttons, not one: "📷 Take photo" and "🖼 Upload".** A single
  `<input type="file">` can offer the camera **or** the library but never both —
  `capture: 'environment'` hides the library outright — so there are two hidden
  inputs and the library one is `multiple`. Don't "simplify" them back together.
  The same constraint is why the between-rounds nudge is a three-way choice
  rather than a confirm — see below.
- **Round badges sit over the photo**, bottom-right, as
  `<span class="photo-badge is-round">`, captioned `Round N` or `End of round N`
  (the latter only from the between-rounds nudge). The same class renders on game
  detail, so a submitted game keeps its round labels.
- **Setup has the same pair of buttons under "Terrain layout"**, and they post
  `isMap: true` with a null `roundNumber` — the table you're about to play on is
  the one photo you can only take before deploying, and tagging it at source
  beats remembering to toggle Map on game detail a week later. Only the **first**
  file of a batch claims the tag (the library input is `multiple`, and a game has
  one table), so picking four photos of your board is not a lottery over which
  one the server's clear-then-set happens to land on last. A photo with no round
  is a Setup photo: `buildPhotoPanel(n)` filters on `round_number === n` and
  never sees them, and the Setup panel filters on `round_number == null`.
- **The draw picker leads with "🎲 Draw at random"**, pinned above the card list —
  tactical secondaries are drawn blind, so picking one off an alphabetical list is
  the unusual case. The free-text "card not listed" entry was absent from the
  picker: an unrecognised name never joins the shared pack (see `docs/SECURITY.md`), so offering to type one here was offering a dead end. `/games/new`
  still has "+ Card not listed" for logging an old game.
- **The army-list textarea is 420px tall** (55dvh on phones), not the generic
  80px box. A real 2000pt list is 30+ lines and the small box meant pasting into
  a letterbox.
- **Between-rounds "snap a photo?" prompt**, asked at most once per round,
  opt-out per account via `users.prompt_round_photo` (checkbox in
  `views/profile.js`). The round screen keeps its own controls either way, so
  turning the nudge off never removes the capability. It offers **both** ways in
  — Take photo and Upload — for the reason in the next bullet: the camera-vs-
  library choice has to be made before the picker opens, so a binary
  `confirmModal` could only ever offer one of them, and a shot already sitting on
  the phone couldn't answer the nudge. That's what `choiceModal` in
  `components.js` exists for; it resolves to the chosen value or `null`, keeping
  the same "back means never mind" contract as the other two modals. Either
  choice stays on the round screen rather than advancing — the picker has to
  close first.
- **Full-bleed layout** via the `live-game-mode` body class — see pitfall #9 for
  the teardown requirement.

### CSS

`app/css/style.css` ends with a `.lg-*` block (~370 lines) — **the app's only
touch-first surface**. 44px tap targets, **16px inputs** (the base is 14px,
which makes iOS Safari zoom the viewport on focus), `env(safe-area-inset-bottom)`
padding on the sticky footer, and a **700px** breakpoint — the same one every
other width query in the file uses. It briefly had its own 760px query; a second
breakpoint 60px away just creates a band where this block has collapsed and the
shared `.form-row` rules have not.

It uses **real class names**, deliberately *not* the
`div[style*="grid-template-columns"]` attribute-selector hack the 700px block
reaches into `game-form.js`'s inline grids — don't, because
its `>` matches nothing while looking like it handled the phone layout.
Don't reintroduce that pattern.
