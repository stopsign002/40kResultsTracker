# Decisions

Format: "We do X. (Was Y until <date>; changed because Z.)" Add a line when a decision is reversed.

- Deletes go to the recycle bin; there is no hard delete. Admin delete archives the row-set into `deleted_items` and an admin can restore or purge it (owner, 2026-11-26). (Docs said "hard delete" until 2026-11-26; the code has archived since the recycle bin was added.)
- Deleting archives rows out rather than setting `deleted_at`. (A soft-delete flag would need gating ~20 queries across stats, warmap, ratings and the games list; one miss leaks a deleted game silently.)
- The vhost `~/sites/base/conf.d/40k.caddy` is the only copy; the repo has no `caddy.example`. (Was a skeleton in the repo until 2026-11-26; it drifted behind the live file and following it would drop the cache, cookie-strip and security-header blocks.)
- The box-wide `~/sites/base/backup.sh` is the only backup; the repo has no per-site backup script. (`scripts/backup.sh` existed but was never in cron; removed 2026-11-26.)
- The 40k security-audit log is not kept; protections still in force are in `docs/SECURITY.md`.
- Secondary cards are match-only, challenger cards auto-insert. (Secondaries auto-inserted into the shared pack until a security audit; a typo became everyone's card.)
- The terrain shot is one of the game's own photos (`game_images.is_map`), not a per-layout picture. (Per-layout pictures until 2026-08-09; two games on "Layout B" are different boards.)
- Nav labels are "New Game" (live tracker) and "Record Game" (after the fact). (Were "Live Game" / "New Game" until 2026-11-03; players kept starting a game in the after-the-fact form.)
- Round-screen scores are "as of the end of that round" (2026-11-03).
- Drafts are not games: no `is_draft` flag on `games`. See the invariants table in CLAUDE.md.
- Role and active status are re-read from `users` on every gated request, and login regenerates the session id. (Were trusted from the 30-day session, with no regenerate, until 2026-11-27; a deactivated or demoted user kept access until the cookie expired. Issue #23.)
