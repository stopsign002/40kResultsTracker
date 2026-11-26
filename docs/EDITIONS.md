# 10th vs 11th edition

`games.edition` ('10'|'11') switches both the entry form and the scoring rules.
New games default to **11**; every game recorded before the column existed was
backfilled to **10** (see the invariant table).

| | 10e | 11e |
|---|---|---|
| Primary mission | one per game (`games.primary_mission_id`) | **one per player**, decided by the Force Disposition pairing (`game_players.primary_mission_id` / `_name`). The games list renders it as `"A vs B"` (`missionLabel()`), since there's no single game-level mission to put in that column |
| Force Disposition | n/a | one per player (`game_players.force_disposition`), 5 values |
| Detachments | one per player | **many** per player (`player_detachments`) |
| Secondaries | 2 slots per round; drawn and scored in the same round | **Tactical or Fixed, chosen per player at setup.** Tactical cards persist in hand — `drawn_round` is when it entered hand, `round_number` is when it **scored** (NULL = never scored). Fixed is two cards chosen up front that never discard and score in any round — see "Fixed vs Tactical secondaries" |
| Challenger cards | yes | **none** — `serializeDraft()` drops them and `computeFinalScores` ignores them |
| Score ceiling | `min(100, primary + secondary + challengers)` | `min(45, primary) + min(45, secondary)` — two independent halves, no cross-subsidy — **plus 15 per half per battle round**, enforced as an input ceiling in the live tracker (see below), not as a clamp in the scoring maths |
| Deployment map / mission rule | game-level | game-level (unchanged) |

- **Scoring** lives in `lib/game-scoring.js`: `computeFinalScores(players, edition)`.
  `edition` defaults to `'10'` so old callers keep their behaviour;
  `routes/games.js` and `POST /drafts/:id/submit` pass the real value.
  `app/js/game-rules.js` mirrors the same maths in `calcTotal()` purely for the
  live readout in **both** `game-form.js` and `live-game.js` — the server value
  is authoritative. Pinned by tests, including the reference game (primary
  rounds 4/8/11/8/15 = 46 raw → clipped to 45, secondaries 32, **final 77**),
  and again through the draft-submit path in `draft-submit.test.js`.
- **Editing safety** — `PUT /games/:id` uses `edition = COALESCE($17, edition)`,
  so a payload that omits `edition` can't silently re-stamp a 10e game as 11e.
  `POST` defaults to 11. **Draft submit forces `'11'`** — the live tracker is
  11e-only, so a 10e game is logged through `/games/new` instead.
- **The 11e form** lays out the pack's **entire** secondary deck as rows (card
  name fixed, you fill Drawn / Scored / VP), mirroring the War Journal app.
  Those three are **number inputs, not dropdowns**, so a row is type-tab-type-
  tab-type. Round fields are lenient while typing and clamped to 1-5 on blur,
  so a stray "7" visibly becomes 5 rather than being dropped at save; blank
  means "not drawn" / "never scored".
  **How much detail was recorded** varies wildly by game, so the per-player
  "Score detail" toggle has three rungs, and `computeFinalScores` keys off the
  **data**, not a stored flag — in strict priority order:

  1. **cards** — `player_secondaries` present → they are the source of truth and
     each round's secondary figure is derived from them.
  2. **rounds** — no cards (and, in 10e, no challengers), but some round carries
     a primary/secondary figure → the typed per-round totals are taken as given.
  3. **final** — nothing broken down at all → the submitted `finalScore` is the
     record, clamped to the edition ceiling (90 / 100).

  Each rung outranks the one below, so adding detail always wins over a coarser
  figure. The critical property is that **an edit round-trip can't silently
  zero a game** — the old unconditional recompute did exactly that to anything
  without cards. Switching the toggle carries the numbers across and confirms
  first if detail would be lost. `scoreMode` is client-only draft state,
  stripped from the payload; `calcTotal()` mirrors the same ladder for the live
  readout. Game detail hides the rounds grid entirely for a final-only game —
  an all-zero grid reads as "they scored nothing" rather than "nobody wrote it
  down".
  The deck is sorted **alphabetically** for entry (you're hunting for the card
  that came up); the game-detail view re-sorts the saved cards **by round
  drawn** so the game reads back chronologically.
  A row only becomes a stored `player_secondaries` entry once it has a drawn
  round, a scored round or a score — untouched rows never reach the payload,
  and a row that's cleared back to empty is pruned. Cards the seed list is
  missing can still be added via "+ Card not listed".
- **Force Dispositions** are the 11e mission generator. There are five — Take
  and Hold, Purge the Foe, Disruption, Reconnaissance, Priority Assets — and
  every detachment is associated with one. Cross-referencing your pick against
  your opponent's yields the named primary mission **each** of you plays, which
  is the whole reason the primary is per-player. 5 x 5 = the 25 named missions
  seeded for the pack. `PRIMARY_MATRIX` in `app/js/game-rules.js` mirrors that
  table (keyed `[yours][theirs]`) and auto-fills both players' primaries once
  both dispositions are set — in the one-page form and in the live tracker's
  Setup step alike; the field stays editable, so it's a shortcut not a lock.
  The matrix is duplicated in the client only — the server just stores whatever
  primary it's sent, and validates `force_disposition` against the 5-value
  whitelist (anything else is stored as NULL).
- **Mission pack `2026 - 2027 Chapter Approved`** carries the full 11e deck:
  **18 secondaries** and **25 primary missions**, sourced from the GDM 2026
  mission database (game-datamissions.com / gdmissions.app) and cross-checked
  against Warhammer Community + Spikey Bits for the disposition list. Four
  secondaries (A Grievous Blow, Assassination, Bring it Down, Engage on All
  Fronts) are additionally the **Fixed** options; all 18 are seeded `tactical`
  because they're all drawable in a Tactical game and `card_type` only drives
  sort order in `reference.js` — it gates nothing.
- **Card name casing** — the first 10 secondaries were transcribed from a
  screenshot of an app that title-cases every word, giving `Bring It Down` /
  `Burden Of Trust`. `seed.sql` carries a guarded rename to GW's casing that
  runs **before** the deck insert, so the existing `card_id` survives and the
  denormalised `player_secondaries.card_name` on already-recorded games is
  dragged along. If you ever re-source card names, follow that pattern rather
  than inserting a second row.
