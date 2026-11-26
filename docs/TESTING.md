# Testing

**Two suites.** Both are `node:test` — no framework, no assertion
library, no mocking library. Run the unit suite before every deploy; run the
integration suite before anything that touches `drafts.js`, `admin.js`,
`archive.js` or the schema.

```bash
bash scripts/test-unit.sh  # ~1.5s, no network, no DB
bash scripts/test-live.sh  # live API + real Postgres
bash scripts/test-live.sh drafts-lifecycle   # one file
```

Both shell out to `docker run`, which is why they live in `scripts/` rather than
as npm scripts. `npm test` inside `api/` runs the same unit glob on the host.

### Unit suite (`scripts/test-unit.sh`)

`--network none`, no database, no containers. It mounts `app/` **read-only**,
because several suites test *frontend* modules — they're dependency-free ES
modules with no DOM access, so they're imported by relative path from `api/test/`
rather than standing up a second runner.

The three additions worth knowing about:

- **`game-rules.test.js`** runs a table of 11 payloads through *both*
  `calcTotal()` (client) and `computeFinalScores()` (server) and asserts exact
  equality. That mirror is hand-maintained and had already drifted: `calcTotal`
  gated its card-detail branch on **secondaries alone** where the server gates on
  **secondaries or challengers**, so a 10e game with a scored Secret Mission and
  no secondary cards read **30 on screen and saved as 40** — the total jumped the
  moment you hit Save. Fixed on the client; that exact case is now case 11.
- **`army-list.test.js`** builds its fixtures with an `encode()` copied
  verbatim from yaab's `storage.js`, so every case is a real round-trip through
  the wire format. It also carries a **format-drift canary**: given
  `YAAB_SOURCE_DIR` (the runner mounts the sister repo at `/yaab`), it reads
  yaab's own `storage.js` and asserts it still declares `EXPORT_PREFIX =
  'YAAB1:'` and writes `v: 2`. It **skips** when the mount is absent — an
  early-warning signal, not a hard dependency. The point is to find out from a
  test run rather than from a user pasting a code that no longer expands.
- **`nav-stack.test.js`** installs a fake `History` / `window` / `document`
  before importing the module, and tracks `url` specifically so it can assert
  **the route never moves while a layer is open** — the failure this module
  exists to prevent.

### Integration suite (`scripts/test-live.sh`)

Joined to the `web` docker network, hitting `40k-api:3000` and `postgres:5432`
directly — no Caddy, no NAT loopback (which doesn't work on this host anyway).
It requires the repo's `.env` and refuses to run without one, so it only runs on
the server. `--test-concurrency=1`: the files share one database.

**It talks to the real database**, alongside real data. The safety property is
naming, not isolation:

- Every row belongs to a user whose username starts with **`zz_test_`**;
  free-text reference rows it invents are prefixed **`ZZ `**.
- `cleanup()` only deletes rows reachable from those users.
- **`zz_test_` is also what keeps a test run out of the operator's inbox.**
  The suite files real games against the real API, so every fixture game used to
  send a "new game logged" email — a dozen a run, plus a "game started" per
  draft, which is enough to burn the shared mailer's Gmail daily quota and take
  mail down for **every** site on the box. `isFixtureActor()` in `lib/mail.js`
  is the guard; `notifyGameLogged` and `notifyGameStarted` resolve the acting
  account and return early on it.
- **`zz-residue.test.js` runs last** (the glob is alphabetical and the run is
  serial) and **fails the build** if anything is left behind — including that the
  11e pack still holds exactly its 18 seeded secondaries.

That last check is not paranoia. Before it existed, fixtures leaked **8 invented
secondary cards into the live 11e mission pack**, where they showed up in every
user's draw picker with no way to remove them. (It's also why secondaries are
match-only now — see `docs/SECURITY.md`.) **If you add a table, add it to
`cleanup()` in FK-safe order.**

**If you add a notification, add it to the fixture guard.** The rule is the same
shape as the residue guard and fails the same way — silently, in someone else's
inbox rather than in the test output. Suppressing mail by unsetting `MAILER_URL`
around the run is the obvious alternative and is **wrong**: an interrupted run
leaves real notifications off for good, and nobody notices an email that didn't
arrive. Key the suppression off the fixture name, which is already load-bearing
here, so there is nothing to switch back on. After touching a mail path, check
`docker logs --since <window> mailer` is empty for the run.

It has happened more than once; for example when
`promoteDetachments` started writing to `detachments`: three `ZZ ` detachments
landed in a real faction's shared library and the suite still went green,
because the sweep and the assertion both enumerated only the mission-pack
tables. `cleanup()` and `assertNoResidue()` now cover `detachments` as well.
The generalisation worth carrying forward: **the residue guard has to grow
whenever the server gains a new "write this on the user's behalf" table**, and
a passing run is not evidence that it did.

### Two harness gotchas (`api/test/integration/_harness.js`)

Read the comments in that file before writing a new
integration test.

1. **`X-Forwarded-Proto: https` is mandatory on every request.** The session
   cookie is `Secure` and the app runs `trust proxy`, so express-session silently
   declines to set it unless `req.secure` is true. Caddy supplies the header in
   production; talking to the container directly, the test must. Without it
   **login returns 200 with no cookie** and the next call 401s for no visible
   reason. (`X-Forwarded-For` is faked per-client too, because `/auth/login` is
   rate-limited per IP and every test client shares one.)
2. **`login()` must drain the response body.** express-session flushes the
   headers and all but the *last byte*, holding that byte until the session store
   write lands in Postgres. `fetch` resolves at the headers, so returning without
   `await res.text()` hands back a cookie whose session row is still 100–300ms
   from existing.

### What isn't covered

No browser-level tests — no DOM, no Chart.js, no canvas. The war map in
particular has **zero** automated coverage, and its determinism guarantees
(pitfall #7) are enforced by review only.
