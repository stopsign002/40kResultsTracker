# Restorable deletes

Deleting a game or a live game no longer destroys it. The whole row-set is
serialised into `deleted_items`, the originals are hard-deleted, and an admin can
put it back from **Admin → Deleted Items**. Only `DELETE /admin/deleted/:id`
actually erases anything.

### Why it archives rows out instead of setting a `deleted_at` flag

This is the design decision to understand before touching any of it. A
soft-delete column on `games` is the obvious shape and it is the wrong one here:
**~20 queries** would need a new `AND g.deleted_at IS NULL`, spread across the 13
endpoints in `stats.js`, `warmap.js` + `warmap-timeline`, `ratings.js`, the games
list and `v_game_player_stats` — the view that (see "View") already can't express
the digital filter, so it couldn't express this one either. Miss a single query
and a deleted game leaks silently back into the stats or onto the war map, where
nobody will notice for weeks.

Archiving the rows *out* means **nothing that reads `games` has to learn about
deletion at all**. The cost is moved to one file that does one job. Keep it that
way.

### The payload

`{ version: 1, tables: [{ name, rows: [...] }] }`, tables in **dependency order**
(parents first) so a restore can insert them straight down the list:

| kind | tables |
|---|---|
| `game` | `games`, `game_players`, `game_rounds`, `player_secondaries`, `player_challengers`, `player_detachments`, `game_images` |
| `draft` | `game_drafts`, `game_draft_images` |

Rows are captured with **`row_to_json(t)`, not the driver's row objects**. That
matters: `row_to_json` renders a DATE as `'2026-07-19'` and a TIMESTAMPTZ with an
explicit offset, so a round-trip through JSONB can't shift a `played_at` a day
either way depending on the session timezone. A game archived on one restart and
restored after another must come back on the same date.

A game's payload also carries `links.submittedDrafts` — the `game_drafts` rows
that pointed at it — so restore can re-point their `submitted_game_id`.

### Restore

`restoreItem` re-inserts every row **with its original primary key**, then resyncs
each SERIAL:

```sql
SELECT setval(pg_get_serial_sequence('<table>', 'id'),
               GREATEST((SELECT COALESCE(MAX(id), 1) FROM <table>), 1))
```

Preserving ids is what keeps `/games/123` links, `banner_first_seen` and audit
rows meaningful. It also means a restore can become **impossible**: if something
else has since taken that id, `GET /admin/deleted` reports `canRestore: false`
and the endpoint 409s rather than colliding.

Columns the table no longer has are dropped on the way in (so a column added by a
later migration restores at its default), and `json`/`jsonb` values are
`JSON.stringify`ed before binding — node-pg would otherwise render a plain array
as a Postgres array literal.

### The FK scrub — why a restore can come back *changed*

An item can sit in the bin while the things it referred to are deleted. The scrub
runs **before any INSERT** and reports what it had to do:

| Situation | What happens |
|---|---|
| Nullable FK whose target is gone (`mission_pack_id`, `faction_id`, `card_id`, `season_id`, `uploaded_by_user_id`, …) | set to `NULL`, counted in `repaired.droppedRefs` (card ids also in `droppedCardIds` — the name is denormalised, so the card still displays) |
| NOT-NULL owner whose account is gone (`games.created_by_user_id`, `game_drafts.owner_user_id`) | falls back to the **restoring admin**, else the lowest-id admin. `repaired.reassignedOwner`. With no users left at all it 409s rather than guess |
| A `game_players` seat whose `user_id` is gone **and** which has no `guest_name` | demoted to `guest_name = "Deleted player #<old user id>"`, counted in `repaired.orphanedPlayers` |

That last one is the subtle one. `game_players.user_id` is in the *nullable* list,
so nulling it is the natural move — but `CHECK (user_id IS NOT NULL OR guest_name
IS NOT NULL)` would then turn an FK violation into a CHECK violation, i.e. the
same failed restore with a worse error message. The demotion is what makes the
seat legal again.

`repaired` is returned by the endpoint, written to the audit log, and **surfaced
to the admin** — a game comes back behind a "Restored, with changes" dialog
listing what moved, a draft behind a toast. Restoring a subtly different game
silently would be worse than failing.

### Photo bytes

`DELETE /admin/games/:id` and `DELETE /drafts/:id` **deliberately leave the files
on disk**. Unlinking there would make a restore come back with no pictures, which
is not a restore. `removeArchivedFiles` — called by `DELETE /admin/deleted/:id`,
*after* the transaction commits and only when the id isn't occupied — is the sole
unlink path. A leftover file is recoverable; a row with no files is not.

**If you add a third deletion path, call `archiveGame`/`archiveDraft`, not `DELETE
FROM`,** and do not unlink anything.
