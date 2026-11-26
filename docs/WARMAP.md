# Theatre of War internals

The map is a deterministic procedural continent ("Boimaggedon") tiled into ~120 evenly-sized **named provinces** via Voronoi + Lloyd's relaxation, each of which is then sliced into **10 sub-cells**. Ownership is decided at sub-cell granularity (1200 of them), so a war front can cut through the middle of a province — which then reads as *contested* — instead of snapping to province edges. Every owned cell belongs to a **(player, faction) banner** — Joe's Necrons and Jane's Necrons are separate units with separate regions but share the Necron green colour. Each banner's label (army_name → display_name → guest name) sits on the *densest* sub-cell of its region — not the centroid, which can land outside a concave or split region — and is wrapped (and shrunk, if need be) to stay inside that region's own borders; no fortress markers are drawn. Rendered as a 40k war-room tactical display: dark navy backdrop, glowing cyan coastline, amber war-front borders, monospace HUD chrome. Same seed → identical output on every device, every browser, forever.

### Constants (immutable)

- `MAP_SEED = 0xDEAD40` — drives the continent silhouette, the province sites, the sub-cell mesh and the procedural province names. **Never change.** (It is the *default*: `renderWarmap` uses the selected season's `seasons.map_seed` when there is one. Starting a new season is the supported way to get a new continent — editing this constant would reshape every past season too.)
- `SUB_PER_PARENT = 10` — sub-cells per province, so 1200 in total. Also frozen: changing it re-partitions ownership for everyone.
- `VIRTUAL_W = 1280`, `VIRTUAL_H = 794` — fixed compute resolution. Map is generated at this size and CSS-scaled for display. Critical for cross-device consistency: same canvas dimensions on every device → byte-identical territory geometry and faction allocation. **Never change.**
- `FACTION_HOMES` — `{ 'Faction Name': [x, y] }` in 0..1 canvas-space. **29 entries**, the same key set as the 29 factions in `seed.sql`. **Append-only.** It is only the *fallback*: a banner uses `banner_first_seen.anchor_x/anchor_y` from the server when set, and falls back to this table (then to `[0.5, 0.5]`) when it isn't. Drives the seed sub-cell each new banner claims (closest unclaimed sub-site to the anchor). Seeds are invisible — they're the stability root, not a drawn fortress. `api/lib/faction-anchors.js` holds a server-side mirror of this table (plus 12 `SPARE_ANCHORS` for the 2nd+ player of a faction); **both copies must be edited together.**
- `FACTION_COLOURS` — `{ 'Faction Name': '#hex' }` lore-matched palette. Same key set as `FACTION_HOMES` (29). `FACTION_GLYPH` is the optional legend emblem and does not need full coverage — it currently has 28 entries, missing only Salamanders, which the legend renders with the `•` fallback.
- `N_TERRITORIES = 120` — total territories on the continent. Changing this changes everyone's map. The Poisson-disc `minDist` scales as `1/sqrt(N)` so spacing stays sane at any N (the formula evaluates to the original 0.07 of canvas at N=50).
- `LLOYD_ITERATIONS = 8` — relaxation passes; more = more even cell sizes.
- `CELL = 4` — Voronoi/raster sample step in pixels.

### Render pipeline (`drawTacticalMap`)

1. **Continent silhouette.** `generateContinent` builds a closed polygon by sampling 96 angles around the canvas centre with multi-octave sine noise and a slight horizontal squash. Result: an organic, asymmetric coastline.
2. **Parent province sites.** `generateTerritories` Poisson-disc-samples `N_TERRITORIES` points inside the polygon with `minDist` scaled as `1/sqrt(N)` so spacing stays sane at any N. These 120 cells are the **named provinces** — `territoryName(parentIndex, seed)` derives `"<Prefix> <Suffix> <NN><L>"` from the seed, so the names are stable for a given map.
3. **Voronoi via grid sampling.** For each grid cell at step `CELL`, find the nearest site (-1 for ocean cells outside the polygon). Land mask is precomputed once.
4. **Lloyd's relaxation.** For 8 iterations: rasterize Voronoi → compute centroid of each cell → move site to its centroid → rasterize again. Result: cells become roughly equal area and similar shape.
5. **Adjacency graph.** `buildAdjacency` walks the grid; cells differing in ownership across an edge are marked as neighbours. This is the **parent** adjacency.
6. **Sub-cell subdivision.** `generateSubTerritories` slices every parent province into `SUB_PER_PARENT = 10` sub-cells via a mini-Voronoi seeded `seed ^ ((parentId + 1) * 2654435761)`, reservoir-sampled from the parent's own grid cells (collected in deterministic `gy,gx` scan order) and relaxed twice *within* the parent, so a sub-cell never crosses a province boundary. That gives **1200 sub-cells** and a second (`subAdj`) adjacency graph. **Ownership is decided at sub-cell granularity, not province granularity** — that's what lets a war front cut through the middle of a province instead of snapping to its edge. The named parent geometry is untouched, so provinces stay lore-stable while the fronts stay fluid.
7. **Per-(player, faction) territory assignment.** `assignTerritories` receives an array of "units" — one row per `(player_key, faction_id)` returned by `/stats/warmap` — and operates entirely on sub-cells. Sort by `first_seen_at`, tiebreak by `unitKey` (`player_key::faction_id`) via codepoint comparison. Five phases:
   - **Seed claim** — each banner claims the closest unclaimed **sub-site** to its anchor (`banner_first_seen.anchor_x/y`, else `FACTION_HOMES`, else `[0.5, 0.5]`), in `first_seen_at` order. The parent of that sub-cell becomes the banner's home province. Seeds are invisible roots; they don't get drawn as fortresses.
   - **Targets** — `target[k] = max(1, round(territory_score / totalScore * NSub))`, i.e. proportional over the 1200 sub-cells.
   - **Parent-priority round-robin expansion** — not a plain multi-source BFS. Each banner claims **one sub-cell per turn**, and prefers to finish the province it is currently filling before opening a new one; a claim must touch a sub-cell it already owns, so growth stays contiguous. When a banner's pending-province list is exhausted it discovers newly-adjacent provinces via `parentAdj` and retries next turn. The result is clusters of *fully owned* provinces (organic shapes inherited from the parent Voronoi) plus a partial conquest along the front, rather than disks.
   - **Pocket adoption** — any sub-cell still unowned adopts a neighbour's banner, repeating until nothing is left. Rare, but a province isolated from every frontier needs it.
   - **Pressure equalization** — repeatedly applies the single best boundary flip, where gain = `deficit[dest] - deficit[donor]`, requiring `gain >= 2` (which makes Σ deficit² strictly decrease, so cascades converge). Two guards: an **anti-tendril** rule (the flipped cell needs ≥2 neighbours already owned by the destination, so flips thicken a border rather than extruding a one-cell string) and `flipKeepsContiguous`, which refuses any flip that would split the donor into islands. Determinism: sub-cells in tid order, neighbours in adjacency-list order, ties to first-found.
   - **Same faction, two players** → two separate territory clusters in the same general region of the continent, distinguished by a bold amber war-front border between them.
8. **Province tallies.** Sub-cell ownership is tallied per parent to get a **majority owner** per province (the "territories" count in the HUD and tooltip) and the full owner set (`provinceOwners`), which is what makes a province read as **contested** when more than one banner holds part of it.
9. **Paint.** `paintTerritories` blends the faction colour into the pixel buffer directly (`getImageData`/`putImageData`) at α 0.72 over the navy backdrop; ocean is left as backdrop. It keeps a neutral-steel branch for unowned land as a safety net, but the adoption fill above means you should never see it — if steel shows up on the live map, assignment failed, not the painter.
10. **Coastline + borders.** Continent edge in glowing cyan (shadowBlur). `drawBorders` takes **both** ownership arrays and draws four tiers: same province + same banner → nothing; different province + same banner → faint cyan province grid line; **same province + different banner → medium amber (a contested province, the front running through its interior)**; different province + different banner → bold amber war front.
11. **Labels.** Each banner's label is drawn on its **densest owned sub-cell** — the one maximising Σ 1/(1+hop) over other same-owner sub-cells reachable through same-owner sub-cells only. A plain centroid would drift outside a concave or two-lobed region; the density measure keeps the label on solid ground. Primary line = army_name (or display_name fallback) in amber monospace; faction abbreviation in cyan below.

   The name is then **fitted to the territory** rather than drawn as one line: `layoutLabel()` wraps it to the owned horizontal run at the anchor, trying line counts 1..`LABEL_MAX_LINES` (each at two widths — balanced `full/n` and the region's own width) and font sizes 12 → 9, plus a handful of placements (anchor x, midpoint of the owned run, ±one line vertically) and up to 6 anchor candidates (top-scoring, then spatially separated ones that can reach a second lobe). The first layout whose sample points all land on owned ground wins; failing that, the highest-scoring near-miss is drawn. Nothing is ever truncated and **words are never broken** — no hyphenation, by explicit preference: a name too long for its region spills over the border as a compact block wrapped at `LABEL_SPILL_WIDTH`, and a single unbreakable word just overflows on its own line. Don't "improve" this by adding mid-word breaks. Measured on a synthetic 22-banner board, label sample points on their own territory went 68% → 97%, widest line 264px → 168px.
12. **HUD chrome.** Scan lines (3px stride), corner brackets, compass with N marker, bottom-right tactical readout (`> WORLD: BOIMAGGEDON`, `> THEATRES:`, `> BANNERS:`, `> FACTIONS:`, `> PLAYERS:`, `> STATUS: ● ENGAGED`).

`drawTacticalMap` returns the `mapState` the interactive chrome reads back:
`{ parentOwnership, subOwnership, owner, parentOfSub, provinceOwners, unitMeta, territoryCount, GW, GH, CELL, subSites }`.

### The view shell around the canvas

`renderWarmap()` wraps the canvas in four controls. None of them touch the geometry — they only change *which* banner data is fed to `drawTacticalMap`, or read back `mapState`.

- **Season picker** — `seasons.list()` up front (failures swallowed, so a server without `/seasons` still renders the map). Shown **only when more than one season exists**. Selecting one rewrites the hash to `#/war` (active) or `#/war?season=<id>` and re-routes the whole view.
- **Per-season map seed** — `renderSeed = seasonObj?.map_seed ? Number(seasonObj.map_seed) : MAP_SEED`. `MAP_SEED` is still the frozen default and the seed Season 1 was created with, but an archived season renders **its own continent** from its `seasons.map_seed`. Everything geometric threads this seed through: `generateContinent`, `generateTerritories`, the per-parent sub-Voronoi (`seed ^ ((p+1) * 2654435761)`) and `territoryName`. So "never change `MAP_SEED`" still holds — starting a *new season* is the supported way to get a new continent.
- **Time-travel slider + ▶** — appended only when the timeline has more than one game. `stats.warmapTimeline(season)` supplies the ticks; `renderAt(idx)` re-fetches `stats.warmap(season, timeline[idx].id)` (i.e. `through_game_id`) and redraws. A `renderToken` counter discards a superseded fetch, so dragging fast can't paint an out-of-order frame. Play auto-advances one checkpoint per **600ms**, rewinding to 0 if already at the end. Same seed + same banner data → historical snapshots are deterministic too.
- **Hover tooltip** — `mousemove` maps client coords through the canvas scale to a grid cell, reads `subOwnership` → `parentOfSub` → province, and shows `territoryName`, the banner (`army_name || player_name`), faction, `W · L · D · win%`, the banner's province count, and `· contested (N banners)` when `provinceOwners[pid].size > 1`. It builds an HTML string, so every interpolated value goes through `escapeHtml()` — keep it that way.
- **Legend** — a `?` button bottom-left toggles a panel listing every faction present with its colour, `FACTION_GLYPH` (fallback `•`), abbreviation and full name. `populateLegend` sorts with codepoint comparison, **not** `localeCompare` (see pitfall #7).

### Territory score formula

Computed server-side in `api/routes/warmap.js`:

```js
const winsWeight   = Math.log1p(wins)            / Math.log1p(totalGames);
const pointsWeight = Math.log1p(adjusted_points) / Math.log1p(totalGames * 75);
const territory_score = Math.min(1, winsWeight * 0.66 + pointsWeight * 0.33);
```

Where `adjusted_points = SUM(final_score * 5 / turn_count)` — i.e., per-game scores normalised to a 5-round equivalent before summing. Saturation thresholds (`log1p(totalGames)` for wins, `log1p(totalGames * 75)` for points) scale with the season so the curve stays meaningful as the season grows.

Tuning notes: ~2:1 wins-vs-points weighting means wins dominate but high-scoring losses still earn meaningful land. Adjust those constants in `api/routes/warmap.js` if the leaderboard feels too lopsided. The log shape gives early games big returns and diminishing returns past saturation.

### Why the map stays geographically stable across regens

**Persistent first-seen timestamps (server-side).** The `banner_first_seen` table holds one row per `(player_key, faction_id)` with a `first_seen_at` set when the banner first saves a game. **That row is never updated** — adding new games, hiding old games, editing a game's `played_at`, even deleting and re-entering all games for a banner can never move it earlier in the order. New banners get `NOW()` on their first save, which is later than every existing banner's `first_seen_at`, so they slot into the back of the seed-claim order without disturbing anyone.

The earlier (broken) approach used `MIN(played_at)` from the live game data. That's NOT monotonic — backdating a game pulls the banner earlier in the order, and `assignTerritories` then re-runs from scratch giving previously-first banners a different seed site. Symptom seen in the wild: "me and the Tyranids basically just traded places, even our territories moved." Fixed.

**Seed-claim determinism (client-side).** `assignTerritories` claims seeds in `first_seen_at` order. Each banner's seed is the closest unclaimed **sub-site** to its anchor at claim time — `banner_first_seen.anchor_x/anchor_y` when the server has one, else `FACTION_HOMES[faction]`, else `[0.5, 0.5]`. Because earlier banners always claim first and the candidate site set is unchanged between regens, every existing banner ends up with the exact same seed site as the previous render. New banners always sort later, so they pick from whatever is left — never displacing an existing seed.

The pressure-equalization phase that runs after the initial fill is also deterministic (banners iterated in `sorted` order, cells in tid order, neighbours in adjacency-list order), so the same scores + same anchors produce a byte-identical map on every device, every session.

What CAN shift between regens: borders move when scores change or banners join/leave, because `totalScore` changes and `target[k]` is recomputed. Same-region behavior holds — a banner's territory grows or shrinks around its seed rather than teleporting elsewhere.

### When the map CAN reshape (edge cases worth knowing)

- The continent itself moves if `MAP_SEED`, `VIRTUAL_W/H`, `N_TERRITORIES`, `SUB_PER_PARENT` or `LLOYD_ITERATIONS` change — every region goes with it.
- A different season renders a different continent **on purpose**, from `seasons.map_seed`. That's the supported way to reshape the world; it leaves past seasons intact.
- Adding a new entry to `FACTION_HOMES` between two existing entries (rather than appending) shifts every later faction's seed anchor. Remember `api/lib/faction-anchors.js` mirrors this table.
- Truncating `banner_first_seen` makes every banner re-claim from scratch in the seeded backfill order, and also drops the per-banner `anchor_x/anchor_y`. Don't do this unless you mean it.

### Recipe: changing what shows on a banner's label

`drawLabels()` resolves the primary label as `u.army_name || u.player_name` inline. To change the displayed text, edit that fallback chain — never derive from `u.faction` (the faction abbreviation is already drawn as a secondary line below the army name). To set/edit a user's army name: Admin tab → user row → "Army" button.

The knobs for how a label is *fitted* are the constants above `drawLabels()`: `LABEL_SIZES` (font step-down), `LABEL_MAX_LINES`, `LABEL_SPILL_WIDTH` (wrap width for names that can't fit anywhere), `LABEL_ANCHOR_CANDIDATES` + `ANCHOR_MIN_SEPARATION`. Raising the line count buys fit at the cost of a taller stack of small text; it was tuned to 4 (5 gained ~0.6pp and looked noisy).
