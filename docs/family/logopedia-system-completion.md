# Logopedia: today-only kiosk and the one system transition (AG-52, item 42)

This note records what was delivered in Yuvomi, what is deliberately **not**
active yet, and the contract the upstream side (Logopedia / AgentOS) has to
fulfil before the automatic closure can run in production.

Base: `newt-build/yuvomi` `main` at
`5b9cf6cd250032fe966caaf9ec9d5b6dd03f5b1b` (annotated tag
`family/kiosk-completion-1`, live image `2.89.15-kiosk-5b9cf6cd`). Item 43
(display authorization, pairing, assignee rule) and item 45 (videogames) are
untouched.

## Roles (do not merge them)

| Fact | Source of truth |
| --- | --- |
| The Logopedia session, its activity, progress and completion | Logopedia / AgentOS |
| The task, its series, its assignees, its rewards and history | Yuvomi |
| Who may see history | Yuvomi. The Logopedia proxy gives the full history to a signed-in **household member** (not only an administrator) and today only to a paired kiosk. The Yuvomi task history follows task visibility and module read permission, not admin status. Guests, housekeeping staff and display accounts are not household members and are denied by the proxy; this is a tightened contract, see the access note below. |

Yuvomi writes **no second archive of progress**, does not use TimeOS, and does
not touch the AgentOS database.

## 1. The kiosk sees only today (UI and server)

### Where the rule lives

`server/routes/logopedia-proxy.js` forwards `/api/logopedia` to the AgentOS API
with a server-side token. It now distinguishes a paired display from a signed-in
human:

- **Paired display (kiosk):** only the current day can be consumed.
- **Signed-in household member:** full view (not only administrators; this is
  the family app, not the private admin surface). The Control Center remains
  private and online, but it is not the only surface that talks to Logopedia.
- **Guest / housekeeping / display account without a valid display device:**
  401. The old proxy checked only `session.userId > 0`; it now uses the same
  `householdMemberSql()` predicate as the rest of the household (#1207).

The pure decision is in `server/services/logopedia-kiosk-scope.js`:

| Request | Kiosk result |
| --- | --- |
| `GET /session/today?date=YYYY-MM-DD` | Allowed only if `date` equals today in the household zone (Europe/Rome here), the raw query is exactly one `date=` parameter, and the date exists in the calendar. |
| `GET /sessions?from=…&to=…` | 403 `history`. Not filtered: the collection is closed. |
| `GET /sessions/:id` | Allowed only if `:id` is the ID of **today's** session. Otherwise 404 `not_today`. |
| `GET|POST /sessions/:id/progress` | Same ID rule. |
| `POST /sessions/:id/complete` | Same ID rule; only `POST`. |
| `POST /session/today`, `PUT`, `DELETE`, … | 405. |
| `/sessions/../…`, `%2e`, trailing segments | Closed answer, no session lookup. |

The ID of today's session is not guessed from the request. The proxy obtains it
authoritatively:

1. after a successful `GET /session/today`, from the returned session object
   (`sessionId`, `plannedDate`);
2. if a progress/complete request arrives first (server restarted, cache empty),
   the proxy reads `/session/today` itself with its service token and primes the
   cache;
3. the cache is keyed by the household day, so yesterday's ID is not an
   authorization tomorrow.

A response to `/session/today` whose `plannedDate` is not today is **not**
forwarded (502): the gate may not become a claim.

### What the shipped bundle actually does

A Chromium fixture loads the real minified bundle from
`public/apps/logopedia/` against a fake AgentOS and a real display cookie. On
"Oggi" it sends exactly:

```
GET /api/logopedia/session/today?date=YYYY-MM-DD
```

with one `date` parameter in the household zone, and it **also** asks for the
history range (`GET /api/logopedia/sessions?from=…&to=…`) while loading. That
second call is the reason the gate sits on the server: the browser really asks,
the proxy answers 403, and AgentOS is never contacted for it. The bundle still
renders its "Date e storico" entry. After that 403 the fixture exercises the
real UI path: it renders "Oggi" / "Un passo alla volta", clicks the synthetic
parent choice, starts the session through the shipped engine, and asserts the
rendered exercise row (`Lista di Comandi`, stage `Riscaldamento`). A 200 on the
Today request alone would not prove that. Hiding the history entry still needs
the Logopedia source and a rebuilt bundle; the server gate makes the data
unreachable regardless.

### Which credential the kiosk uses

The kiosk authenticates with the httpOnly `yuvomi.display` device cookie. The
browser never sees `FAMILY_LOGOPEDIA_TOKEN`; the proxy adds it server-side. The
pairing route destroys a pre-existing adult session before redeeming the code,
so the wall tablet normally has the display cookie only. If both a display
cookie and an adult session are present, the proxy treats the request as a
kiosk (the display wins). Removing the display cookie and signing in as an adult
is an adult principal, not a kiosk bypass. No other scope is widened: guests,
staff and display accounts without a device do not reach the proxy.

### Provenance of the bundle (read-only qualification)

The bytes came into Yuvomi in the recovery commit `a67ee85d` (image
`yuvomi-fork:2.89.14-no-kiosk-logout`). They carry no source map, no
`version.json`, no build SHA/`builtAt` and no `family-build` stamp. The only
metadata is the hashed filename and the code itself. Current served hashes:

```
logopedia.html                    f25c70f11f438ad4f7a9819856b3cde39daf71f3e686e51e5715af49be2e8cf7
assets/logopedia-D5DFd2bd.js      a8431caa457ee0520ae427383c86fdd6bbb1e2c6ed783d935af42203855c463f
assets/logopedia-ByLUIBJ9.css     6d4daaa7b41720f81f2825a00b5dc3f4a96cfea522e495a081f591afb08847ab
```

What matches, exactly:

| Bundle evidence | AgentOS source |
| --- | --- |
| `gabry-family-kiosk:logopedia` storage key, the client error sentences, base `/api/logopedia`, `getTodaySession`/`getSessions`/`getProgress` endpoints | `apps/family-kiosk/src/data/logopediaClient.ts`, `logopediaStorage.ts`, `logopediaDates.ts` |
| Italian UI strings (`Un passo alla volta`, `Date e storico`, `Nessuna sessione pronta per oggi`, `Lista di Comandi`, the story fixture strings) and `lp-*` classes | `apps/family-kiosk/src/modules/logopedia/LogopediaModule.tsx` and `.css` |

Those files are byte-identical between AgentOS `origin/main`
(`7c7b5d15da1e…`) and commit `3122d472ab5d` (2026-10-29, the last commit that
touched `apps/family-kiosk`); the current blob SHAs are
`9a54c1a27fc0…` (`LogopediaModule.tsx`), `f005290290cc…` (`.css`),
`2c92f92bd001…` (`logopediaClient.ts`), `2990e51bb182…`
(`logopediaStorage.ts`) and `26478c3d23ce…` (`logopediaDates.ts`). So the
**module/client source** is attributable to that AgentOS revision or a later
commit with no change to those files. The **entry and build** are not.

The missing piece is exact:

- AgentOS has no `apps/family-kiosk/logopedia.html` and no standalone
  `logopedia-main.tsx` in any ref or in the repository history (`git log --all
  --name-only -- '*logopedia.html'` is empty).
- Current `apps/family-kiosk/index.html` is titled `Family OS`, loads
  `src/main.tsx` → `App`, and builds a shell containing many modules. Its output
  is `dist/index.html` + `assets/index-*.js`, not this artifact. The committed
  `apps/family-kiosk/dist/index-*.js` from 2026-10-25 is also a shell build and
  has a different hash.
- Therefore the standalone HTML shell, the Vite base (`/apps/logopedia/`), the
  `build.rollupOptions.input` and the exact dependency/lockfile state that
  produced `logopedia-D5DFd2bd.js` were never versioned. The exact revision and
  bytes cannot be qualified from this repository.

A reproducible build would need, in AgentOS (not done here):

1. `apps/family-kiosk/logopedia.html` (`#root`, title `Logopedia`, module
   `/src/logopedia-main.tsx`) and a `logopedia-main.tsx` that mounts
   `LogopediaModule`; or a second Vite config with the same entry.
2. `base: '/apps/logopedia/'` and a `build.rollupOptions.input` naming that
   entry, so asset URLs become `/apps/logopedia/assets/…`.
3. `pnpm --filter @agent-os/family-kiosk build` (same pnpm lockfile/Node
   version) and a manifest with the AgentOS commit + dependency lock hash.
4. Copy `dist/logopedia.html` and the hashed `logopedia-*.js/.css` into
   `public/apps/logopedia/`, then compare sha256 with the Yuvomi bytes.

Until that artifact/entry is recovered, no UI build can be attributed or
changed. The exact thing to recover is the standalone Vite entry plus the
AgentOS commit/build environment that produced `logopedia-D5DFd2bd.js`; a
different rebuild is not proof of the served UI.

### Why the UI is not patched

`public/apps/logopedia/` contains only the prebuilt artifact:

```
logopedia.html
assets/logopedia-D5DFd2bd.js   (minified, ~322 KB)
assets/logopedia-ByLUIBJ9.css
```

There is no source, no source map and no build script for it in this repository.
The build is produced by the Logopedia app, not here. Patching the minified
bytes would be neither reviewable nor reproducible, so it was not done. The
server gate above is what makes "today only" true for the kiosk; the bundle
cannot fetch history even if its own navigation still offers the page. Hiding
the history entry in the app itself is follow-up work **in the Logopedia
source**, followed by a rebuilt, attributed bundle.

## 2. The one system transition

`server/services/logopedia-system-completion.js` implements
`applyLogopediaSystemCompletion({ database, config, event, now })`.

It is **not mounted on a route and not scheduled**. There is no emitter, no
cron, no browser trigger and no display trigger. The tests drive it directly
with synthetic fixtures.

### Protected binding (`config`)

Read from `sync_config.logopedia_completion` by
`readLogopediaCompletionConfig(database)`:

```json
{ "seriesTaskId": 42, "assigneeUserId": 7 }
```

- `seriesTaskId` and `assigneeUserId` are positive integers and mandatory.
- An optional `date` (YYYY-MM-DD) must match both the event and today.
- Title, points, visibility and the assignee of the occurrence are **not**
  accepted from the caller; they come from the task row and its assignments.

The key is server-side configuration, not a request body and not a display
write path.

### Authoritative event (`event`)

```json
{ "sessionId": "opaque-session-id", "occurredOn": "YYYY-MM-DD", "completed": true }
```

- `completed` must be the boolean `true`.
- `occurredOn` must be exactly today in the household zone.
- `sessionId` must match the Logopedia session-ID shape
  (`^[a-z0-9][a-z0-9._:-]{1,96}$`). It is returned in the result and stored as
  the opaque reference `logopedia:<sessionId>` on the completion row. No
  session content, word, stage or clinical data is written.
- Missing, ambiguous, different date, wrong principal or wrong assignee → no
  effect.

### What the transition does

1. Finds the series chain from `seriesTaskId` (`recurrence_origin_id`,
   `parent_task_id IS NULL`) and the single occurrence with `due_date = today`.
   Zero or more than one candidate → no effect.
2. Checks that the occurrence has the configured assignee in
   `task_assignments`. It refuses a series whose rule another app owns
   (`external_rrule`) and a mirrored series (`external_source` other than
   `local`), whose status change belongs to the route's outbound path.
3. In **one transaction**: conditional `UPDATE … SET status = 'done' WHERE id =
   ? AND status != 'done'`, then the existing `syncTaskRewards` (points and
   series cap), the existing `syncTaskCompletion` with
   `source = 'system'`, `user_id = assigneeUserId`, `done_by_user_id = NULL`,
   then the existing recurrence writer `spawnRecurrenceFollowup`.
4. Returns `completed` or a reason (`already_done`, `no_occurrence`,
   `ambiguous_occurrence`, `wrong_assignee`, `date_mismatch`, `not_completed`,
   `foreign_series`, `no_config`, …).

The history therefore distinguishes a system transition (`source: "system"`,
`actor_kind: "system"`) from a human tick (`source: null`, `actor_kind:
"human"`) and from the CalDAV sync (`source: "caldav"`, `actor_kind: "sync"`).
For a system entry the beneficiary is **not** reported as the actor:
`done_by_user_id` and `person_*` are null, while `user_id` / `beneficiary_*`
name the member who receives the credit. `reference` carries the opaque event
reference. No payment, no new reward and no extra notification is created: the
assignee receives the points and the streak the series already provides, at
most once.

### Idempotency

- `task_completions.task_id` has a UNIQUE index.
- The status change is a conditional `UPDATE` inside a transaction.
- The reward writer refuses a second net credit and applies the series cap.
- The follow-up writer creates at most one successor per completion.
- The driver is synchronous, so a replay or a second connection sees `done` and
  returns `already_done`. A simultaneous manual tick wins the same race: the
  automation does not overwrite it or book again.

### Attribution: actor, beneficiary and credit are three different facts

A system completion is recorded as:

| Field | Value | Meaning |
| --- | --- | --- |
| `source` | `"system"` | the event that caused the transition |
| `actor_kind` (read projection) | `"system"` | no human actor; the system transition acted |
| `user_id` | configured `assigneeUserId` | beneficiary: receives the points and the streak (existing `rewardTargets` rule) |
| `done_by_user_id` | `NULL` | no human was named as having done it |
| `person_user_id` / `person_*` (read projection) | `NULL` | the beneficiary is not presented as the actor |
| `beneficiary_user_id` / `beneficiary_*` (read projection) | configured assignee | the member credited for the task |
| `reference` | `logopedia:<sessionId>` | opaque, durable event reference |

Human entries keep `source = NULL`, `actor_kind = "human"`, `user_id` = who
ticked and optional `done_by_user_id`; CalDAV entries keep `source = "caldav"`,
`actor_kind = "sync"`, both people null. The existing `person_*` projection is
unchanged for both. The history UI now renders a system entry as
`Automatic · for <beneficiary>` (localized), never as `<beneficiary> did it`.

AGENTE'S `family_role` IS NOT AN ACTOR. Leo/Yoshi roles are a household/profile
attribute, not an authenticated identity for closing a task. The transition
never attributes the effect to Leo, Yoshi or any other member: the only actor is
the authenticated machine event (`source = system`, `actor_kind = system`); the
configured assignee is only the beneficiary of the credit and the receipt. A
caller cannot supply a human principal, and no effect exists without the
authenticated service path.

### Durable receipt of the session proof

The opaque session reference is stored in `task_completions.reference`
(additive migration 297, `TEXT`, nullable). The value is
`logopedia:<sessionId>`; a later audit can trace which Logopedia session closed
which occurrence without reading session content. The row lives exactly as long
as the completion/history row: deleting the task still deletes its history by
design, and this is not a second archive of progress.

Compatibility and rollback:

- Old rows read `NULL`; a writer that does not know the column still works
  against the 297 schema (fixture-qualified). No backfill, no data rewrite, no
  index required for correctness (the completion row is found by `task_id`).
- **The previous build does NOT start on a 297 database.** `init()` refuses an
  unknown migration (`[DB] This database was written by a newer Yuvomi …`, exit
  1) and `checkBackupFile()` refuses a 297 backup (`backup_newer_version`); both
  measured with the previous revision `5483bb1f` itself. So a version rollback
  is previous image **plus** the pre-update backup at schema 296 — never a
  code-only downgrade and never a blind restore after later family writes. See
  "Activation, stop and rollback" below.
- Numbering follows the coordinated order. `main` (`5483bb1f`) already carries
  Videogames #3 as 295 and Agente #6 as 296; this branch was rebased onto that
  `main` and takes the first free number, **297**, updating the SQL, the schema
  mirror and this note in the same rebase. 295 is only a development number
  from the pre-rebase branch and was never applied anywhere. No live migration
  is applied by this PR.

## 3a. The reception adapter (implemented, NOT mounted, off by default)

`server/services/logopedia-completion-intake.js` is the Yuvomi side of the
reception contract. It is **not a route**, is imported by no server path (a
guard fails if that changes), and is disabled unless an operator constructs it
with `enabled: true`, an emitter identity and a credential verifier. Today the
only construction with those three is the fixture.

Contract of `receive({ emitter, credential, event })`:

| Input | Rule |
| --- | --- |
| `emitter` | must equal the configured machine identity (e.g. `agentos.logopedia`) |
| `credential` | service credential verified by the injected function; default rejects everything |
| `event.reference` | opaque session reference, same shape as the Logopedia session ID |
| `event.occurredOn` | canonical `YYYY-MM-DD` in Europe/Rome, a real calendar day |
| `event.completed` | must be the boolean `true` |
| anything else | rejected: `assigneeUserId`, `seriesTaskId`, `taskId`, `title`, `points`, `progress`, `parent`, `story`, `words`, `clinical`, unknown fields |

Responses: `200 completed` / `200 already_done`; `400` invalid payload; `401`
wrong emitter or credential; `409 no_config`; `422 <reason>` for an
authoritative-but-ineffective event (`date_mismatch`, `no_occurrence`,
`ambiguous_occurrence`, `wrong_assignee`, `no_series`, `not_a_series`,
`not_completed`, `foreign_series`); `502 retry` on infrastructure failure.

The task, the assignee, the reward and the title are **never** taken from the
event: they come from the trusted `sync_config.logopedia_completion` binding and
the task row. The actor is the authenticated machine event (`source = system`,
`actor_kind = system`); the assignee is only the beneficiary of the credit and
the reference. A caller cannot name a human, and Leo/Yoshi `family_role` is a
profile attribute, never an authentication.

### Retry after the day changes: no backfill, and how the miss is signalled

The date check is against **today** in the household zone. An event for
yesterday that arrives after midnight answers `422 date_mismatch` and writes
nothing: not the open occurrence of yesterday, not today's. The same is true
for a missing/ambiguous occurrence (`no_occurrence` / `ambiguous_occurrence`)
and for an incomplete session (`not_completed`). Yuvomi does not retry on its
own, does not create an occurrence and does not move a completion. The **miss
is signalled only in the response**; the emitter's own retry ledger/alert is the
place that must surface it, because only it knows whether the fact is still
worth a human look. A later legitimate event for a new day is a new fact and
closes exactly that day's occurrence if it exists.

### What the fixture proves and what it cannot

`test:logopedia-completion-intake` proves the receiver against a **declared
stub** emitter (own identity, own credential, synthetic DB): disabled-by-default
behaviour, authentication, payload rejection, exact occurrence, attribution,
single credit, single successor, history causality, replay, manual-first race,
`502` without half-state plus retry, midnight/DST, and the day-change retry.
It does **not** prove that AgentOS persists the completion and sends the event.
That end-to-end piece is missing until an emitter and a service credential
exist; no route is mounted, nothing runs in production.

## 3. Upstream contract required before activation

The function stays unexposed until AgentOS provides a canonical completion
signal. The Yuvomi side needs exactly this:

1. **A backend-to-backend event after canonical completion.** It must be emitted
   by the Logopedia/AgentOS service that owns the session, after the session
   reaches its canonical completed state — not from the kiosk browser, not from
   a human token, not from a display token, not from a generic public endpoint.
2. **A dedicated service credential.** A secret with a narrow scope for this one
   event, held only by Yuvomi's server environment; no user impersonation and no
   direct external DB write.
3. **Payload limited to the three fields above.** The sender must not choose the
   task, the assignee, the points or the title.
4. **At-least-once delivery with retries.** Duplicate delivery is safe by
   construction. On success Yuvomi answers 2xx for both `completed` and
   `already_done`; a 4xx means "no effect, do not retry"; a 5xx means "retry".
5. **A decision on the transport** (signed webhook, mTLS, queue) and the path.
   When that exists, the adapter should:
   - read `sync_config.logopedia_completion`;
   - verify the service credential *before* decoding the event;
   - call `applyLogopediaSystemCompletion`;
   - map `completed`/`already_done` to 2xx, invalid/ambiguous/mismatch to 4xx,
     and infrastructure failures to 5xx;
   - not expose any route to a browser or a display.

Until then: no route, no job, no production effect. A unit test is not evidence
of a live automatic closure.

## 4. What the tests prove

| Area | Test | Proven |
| --- | --- | --- |
| Kiosk today-only decision | `test/test-logopedia-kiosk-today.js` | Exact date, raw-query variants, history closed, ID/method checks, cache per day, traversal. |
| Real proxy + fake AgentOS | same suite | Display: today allowed, history 403 without upstream call, foreign ID 404 without upstream call, progress/complete allowed, query variants 400. Human: history and other IDs still 200. No credential: 401. No token: 503. |
| Midnight/DST | same suite | `todayKey` in Europe/Rome at 23:30 UTC and around both DST boundaries. |
| System transition | `test/test-logopedia-system-completion.js` | Config validation, event validation, no/ambiguous occurrence, wrong assignee, foreign series, success, next occurrence, replay, two connections, incomplete delivery then recovery, history shape, no impact on another series. |
| Attribution | `test/test-logopedia-system-completion.js` | System row has `source=system`, `user_id=beneficiary`, `done_by=null`, `actor_kind=system`, `person_*=null`, `beneficiary_*` set; human and CalDAV projections unchanged. |
| Durable receipt | same suite | `reference='logopedia:<sessionId>'` on the row and in `completionFeed` / `seriesHistory`; no clinical keys. |
| Served artifact | `test/test-logopedia-artifact.js` | Committed bytes match the build manifest (source `c00de8b…`, 13 input hashes incl. lockfile `c0dc691c…`, three outputs, 332644 bytes); `logopedia.html` is a byte copy of `index.html`; relative assets, no remote, same-origin client, `history:!1` entry. |
| Artifact in a browser (mobile) | `test/test-logopedia-bundle-today.js` (Chromium, 390x844, from `dist/`) | Exactly one `GET /session/today?date=…`; **zero** history requests; Oggi + exercise rendered; progress written; completion once; reload restores the completed state; the proxy still refuses history 403 and another day 404 even for a direct fetch; only the httpOnly display cookie, no bearer, no adult session, no overflow. |
| Upgrade 295→296→297 | `test/test-logopedia-schema-upgrade.js` | Videogames/Agente rows and FKs survive, `reference` arrives (old rows NULL), 296→297 applies only 297, and the rollback fixture (old-shape insert, file copy, no re-run) holds. |
| Reception adapter | `test/test-logopedia-completion-intake.js` | Disabled by default; 401/400/422 without effect; confirmed event closes exactly one occurrence with one credit, system actor, beneficiary, reference, one successor; replay/manual-first/502+retry; day-change retry closes neither yesterday nor today. |
| Native writer | `test/test-tasks-recurrence.js`, `test/test-task-completion-writers.js`, `test:task-rotations` chain | The recurrence writer was moved to `server/services/task-recurrence-writer.js`; the existing suites still pass, so the route behaviour is unchanged. |

### UI compatibility and who sees what

The served artifact is the build of AgentOS PR #42 (`history: false`): no
«Oggi / Date e storico» switch, no calendar and no history request at all. It is
committed byte for byte with its manifest; the old recovered bundle
(`logopedia-D5DFd2bd.js`, which did ask for history) is gone from this branch.
The server gate remains the second lock: even a modified client gets 403 for
history and 404 for another day. The artifact packaging is documented in
`docs/family/logopedia-today-artifact.md`.

`/api/logopedia` full history is available to **any signed-in household
member**, not only an administrator. The admin privacy of the Control Center is
a different surface and is unchanged. The proxy now uses the household-member
predicate, so a split-expenses guest or housekeeping account that previously got
through the old `session.userId > 0` check is denied. That is an intentional,
documented tightening, not a silent role change; it matches the proxy's own
header comment ("a signed-in household member of this fork"). The Yuvomi task
history endpoint is still governed by task visibility plus `tasks` read
permission, not by admin status.

Not proven here: that AgentOS persists and emits the completion event, that a
service credential is configured, that the artifact bytes are served from the
real trial image (no Docker socket on this machine), or that anything closes
automatically in production. Those are the wiring and authorization items
above.

## 4b. Activation, stop and rollback (proposal, none of it executed)

Order for the writer slot after the coordinator's receipt and gate:

1. **Preconditions**: this PR reviewed and green; migration 297 applied by the
   normal deploy; `sync_config.logopedia_completion` bound to the real series
   and assignee; an AgentOS emitter plus a service credential exist; the kiosk
   artifact is served by the image; alerting for `4xx` answers of the emitter
   is in place.
2. **Activate the reception only** (not the artifact): construct the adapter
   with `enabled: true`, the emitter identity and the credential verifier, and
   reach it through a backend-to-backend path. The transition is still the only
   writer.
3. **Observe one real day** with the CC closed: exactly one occurrence, one
   credit, one successor, one system entry with the reference. A `422` is an
   alert, not a retry.

**Stop** is separate from **rollback**:

- **Stop the adapter/transport**: disable the intake (flag off / credential
  revoked). That stops any new automatic closure immediately; the kiosk, the
  history and the artifact keep working, and no data is rolled back.
- **Stop the artifact**: serve the previous directory or image tag. The
  artifact has no data of its own.
- **Roll back the version — NOT code-only.** Measured with the previous
  revision's own source and real `server/index.js` (`main` `5483bb1f`, knows up
  to 296), in isolation on fixture databases:

  | Database | Previous revision |
  | --- | --- |
  | schema 296 | starts (`Connected: … | Schema v296`) |
  | schema 297 | **refuses**: `[DB] This database was written by a newer Yuvomi … Running an older version on a newer database is not supported`, exit 1 |
  | schema 297 + `DB_ALLOW_NEWER_SCHEMA=1` | starts with the explicit warning that writes may be lost — unsupported emergency switch |
  | schema 298 (synthetic) | **refuses** with the same message |
  | `checkBackupFile()` on a 297 backup | **refuses** with `backup_newer_version` |
  | `checkBackupFile()` on a 296 backup | accepts (version 296) |

  Measured 2026-12-07 on this machine, in isolation, with no Docker, no live
  database and no secrets. Commands (reproducible; the fixture databases are
  synthetic, no live data):

  ```sh
  git worktree add --detach /tmp/yv5483 5483bb1f
  ln -s "$PWD/node_modules" /tmp/yv5483/node_modules
  # build 296/297/298 fixtures with this branch's migrations, then:
  cd /tmp/yv5483
  DB_PATH=/tmp/rollback-fixture/db296.sqlite PORT=0 BIND_ADDRESS=127.0.0.1 \
    SESSION_SECRET=… BACKUP_ENABLED=false DB_ENCRYPTION_AUTO_KEY=false \
    YUVOMI_DEV_FRONTEND=vite node server/index.js        # starts
  DB_PATH=/tmp/rollback-fixture/db297.sqlite … node server/index.js  # exit 1
  ```

  Therefore: after 297 has been applied, rolling back to the previous image
  requires the previous image **and** the backup taken **before** the update
  (schema 296), which the old build accepts. A blind restore of that backup
  after later family writes would discard them and is **not** part of this
  plan: stop all writers, use the operator's backup/restore path with its
  rollback copy, and expect the old build to refuse a 297 file and a 297
  backup. `DB_ALLOW_NEWER_SCHEMA=1` is documented as an at-your-own-risk
  emergency, never the runbook.
- Fixture qualification in the repo: `test:logopedia-schema-upgrade` proves the
  schema tolerates an old-style **writer** and that a 297 file reopens without
  re-running migrations — not that the old build starts.
  `test:logopedia-rollback-guard` proves the real `init()`/`checkBackupFile()`
  refusal on the running build with a synthetic future migration; the previous
  revision was measured by hand above because CI clones shallow.
- **Do not renumber applied migrations** (295/296/297). A future schema change
  takes 298+.

## 5. Deliberately unchanged

- Display authorization, pairing and the "only the assignee may tick" rule
  (item 43).
- Videogames (#3) and Agente (#6) migrations, data, guards and tests; this
  branch carries their `main` state unchanged and only adds 297 on top.
- Adult profiles and other authorized integrations outside this scope.
- Migration 297 adds `task_completions.reference` (nullable, no backfill). The
  binding still uses the existing `sync_config` table; no other schema change.
  See the receipt section for compatibility, rollback and the item-45 number
  coordination.
- No SSH, no production database, no real data, no secrets, no grant change, no
  deployment, no job start.
