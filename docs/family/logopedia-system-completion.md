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
(additive migration, `TEXT`, nullable; final number chosen after Agente). The value is
`logopedia:<sessionId>`; a later audit can trace which Logopedia session closed
which occurrence without reading session content. The row lives exactly as long
as the completion/history row: deleting the task still deletes its history by
design, and this is not a second archive of progress.

Compatibility and rollback:

- Old code ignores the new column; old rows read `NULL`. No backfill, no data
  rewrite, no index required for correctness (the completion row is found by
  `task_id`).
- Reverting this PR leaves a nullable column behind; that is harmless. A
  platform with SQLite `DROP COLUMN` can remove it, but the default rollback is
  code-only.
- Migration number 295 is already used by Videogames #3, which landed on `main`
  first. This branch deliberately keeps its pre-#3 base until the coordinated
  **Agente → Logopedia** step; the final rebase will start from the verified
  `main` and take the first free number after Agente, updating the test and
  schema mirror in that rebase. No number is reserved now, #3 is not touched,
  and no live migration is applied.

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
| Shipped bundle | `test/test-logopedia-bundle-today.js` (Chromium) | Real minified bundle sends `GET /api/logopedia/session/today?date=…` with exactly one date and also asks for history; proxy answers history 403 and never calls AgentOS; after that it renders Oggi, clicks the real parent choice/start path and shows the exercise row (`Lista di Comandi`, stage `Riscaldamento`); browser has only the httpOnly display cookie and no Bearer token/adult session. |
| Native writer | `test/test-tasks-recurrence.js`, `test/test-task-completion-writers.js`, `test:task-rotations` chain | The recurrence writer was moved to `server/services/task-recurrence-writer.js`; the existing suites still pass, so the route behaviour is unchanged. |

### UI compatibility and who sees what

The shipped bundle is not patched (no source, no source map, no build script in
this repo). It still renders "Date e storico"; the proxy answers that call with
403, and the data never reaches the kiosk. This is a server-enforced limitation,
not a hidden UI deletion.

`/api/logopedia` full history is available to **any signed-in household
member**, not only an administrator. The admin privacy of the Control Center is
a different surface and is unchanged. The proxy now uses the household-member
predicate, so a split-expenses guest or housekeeping account that previously got
through the old `session.userId > 0` check is denied. That is an intentional,
documented tightening, not a silent role change; it matches the proxy's own
header comment ("a signed-in household member of this fork"). The Yuvomi task
history endpoint is still governed by task visibility plus `tasks` read
permission, not by admin status.

Not proven here: that AgentOS emits the event, that the credential is configured,
that the bundle hides the history entry, or that anything closes automatically
in production. Those are the wiring and authorization items above.

## 5. Deliberately unchanged

- Display authorization, pairing and the "only the assignee may tick" rule
  (item 43).
- Videogames / item 45 branch and files.
- Adult profiles and other authorized integrations outside this scope.
- An additive migration for `task_completions.reference` is added (nullable, no
  backfill); its final number is chosen after Agente. The
  binding still uses the existing `sync_config` table; no other schema change.
  See the receipt section for compatibility, rollback and the item-45 number
  coordination.
- No SSH, no production database, no real data, no secrets, no grant change, no
  deployment, no job start.
