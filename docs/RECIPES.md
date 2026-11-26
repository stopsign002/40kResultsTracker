# How to add things (recipes)

### A new mission pack

1. `api/db/seed.sql` — append:
   - `INSERT INTO mission_packs (name) VALUES ('Pack Name') ON CONFLICT (name) DO NOTHING;`
   - Then 5 `INSERT INTO ... SELECT id, n FROM mission_packs, (VALUES ...) AS d(n) WHERE mission_packs.name = 'Pack Name' ON CONFLICT DO NOTHING;` blocks for `primary_missions`, `deployment_maps`, `mission_rules`, `secondary_cards` (with `card_type`), `challenger_cards` (optional)
2. Restart the container (`docker compose up -d --build` or just `docker restart 40k-api`). The new pack appears in the New Game form's mission-pack dropdown automatically.

### A new secondary or challenger card to an existing pack

Just append to the right `INSERT INTO secondary_cards / challenger_cards` block in `seed.sql`. `ON CONFLICT DO NOTHING` makes it safe to re-run.

### A new faction

1. `api/db/seed.sql` — append to the `INSERT INTO factions (name) VALUES …` block, then add a `INSERT INTO detachments` cross-join for that faction's detachments
2. `app/js/views/warmap.js` — append to `FACTION_HOMES` (lore-accurate `[x, y]` in 0..1 space — drives the seed site; anchors are not drawn) and `FACTION_COLOURS` (canonical hex). Optionally extend `FACTION_GLYPH` if you want a legend emblem. **Append, never reorder existing entries.**
3. Restart container

### A new stats chart

1. Backend: add a new handler in `api/routes/stats.js` (or a new route file mounted under `/stats`)
2. Client: add a method on the `stats` export in `app/js/api.js`
3. View: render the chart inside `app/js/views/stats.js` via Chart.js (already loaded globally in `index.html`)

### A new view / page

1. Create `app/js/views/foo.js` exporting `renderFoo(state, ...)`
2. Add a `<script type="module" src="/js/views/foo.js"></script>` line to `app/index.html` (script order doesn't matter — they're modules)
3. Import in `app/js/app.js`: `import { renderFoo } from './views/foo.js';`
4. Add an entry to the `routes` array
5. Add a `navLink('/foo', 'Foo')` to `navItems` (and gate by role if needed: `if (state.user.role === 'admin')`)

### A new permission rule

1. New middleware in `api/lib/auth.js` (e.g. `requireOwner`)
2. Apply in the relevant route module
3. Mirror the gating in `app.js` `navItems` (hide nav link) AND in any view that should refuse the action (e.g. early-return with a "permission denied" panel)

### A schema change to an existing table

Append a guarded `ALTER TABLE` block to `api/db/schema.sql` — see the `player_challengers.round_number` and `users.army_name` migrations for the pattern. Plain `CREATE TABLE IF NOT EXISTS` does NOT alter existing tables.

### A new user-profile field (e.g. preferred general's name, banner colour…)

1. `api/db/schema.sql` — add the column to `CREATE TABLE users` AND a guarded `ALTER TABLE` block (so existing installs migrate)
2. `api/routes/admin.js` — accept the field in `POST /admin/users` and `PATCH /admin/users/:id`; include it in the `RETURNING` clauses
3. `api/routes/auth.js` — if the user should see their own value, add it to the `/auth/me` response
4. `app/js/views/admin.js` — wire input into the create form + a per-row edit button
5. Anywhere the field affects display (war map, stats labels) — pull it through the relevant `routes/*.js` SELECT and use it client-side

The `users.army_name` column follows this exact pattern end to end.
`users.prompt_round_photo` is the second worked example — same guarded ALTER,
same `/auth/me` exposure, but it's user-owned rather than admin-owned so it wires
into `views/profile.js` and `PATCH /auth/me` instead of the admin panel. Note its
`PATCH` uses `COALESCE($2, prompt_round_photo)`: a partial update that omits the
field must not silently reset it, which is a trap on any NOT NULL column with a
meaningful default.

### Backfilling DB rows after a schema/behaviour change

If the meaning of an existing column changes (e.g. "guests typed by name should now be linked to user accounts"), append an idempotent `UPDATE … FROM …` block at the bottom of `api/db/seed.sql`. Idempotent means: write it so it finds zero rows on the second run. Example pattern from the guest-name → user_id linkage:

```sql
UPDATE game_players gp
SET user_id = u.id, guest_name = NULL
FROM users u
WHERE gp.user_id IS NULL
  AND gp.guest_name IS NOT NULL
  AND u.is_active = TRUE
  AND LOWER(u.display_name) = LOWER(gp.guest_name);
```

Don't gate it on a "have I run this once" flag — let it run every container start. PG handles "no matching rows" instantly.

### Linking a guest to a registered user (manual)

Comes up when an admin creates a user account *after* they've already played as a guest. Pure data fix, no code change. See pitfall #8 for the full reasoning. Two paths:

- **One user, surgical:** open each affected game, click Save. `resolvePlayerIdentities` rewrites `game_players.user_id` and `recordBannerFirstSeen` writes the matching `user:<id>` row.
- **Bulk:** `docker compose restart 40k-api`. The seed.sql backfill `UPDATE` runs and links every guest whose name case-insensitively matches an active user.

Orphan `banner_first_seen` rows keyed `'guest:Name'` are harmless after either fix — they don't render. Cleanup query in pitfall #8 if you want them gone.
