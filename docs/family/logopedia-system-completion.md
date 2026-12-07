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
| Who may see history | Yuvomi (private Control Center, signed-in human) |

Yuvomi writes **no second archive of progress**, does not use TimeOS, and does
not touch the AgentOS database.

## 1. The kiosk sees only today (UI and server)

### Where the rule lives

`server/routes/logopedia-proxy.js` forwards `/api/logopedia` to the AgentOS API
with a server-side token. It now distinguishes a paired display from a signed-in
human:

- **Paired display (kiosk):** only the current day can be consumed.
- **Signed-in human:** full view, unchanged. The Control Center is private and
  online.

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
  (`^[a-z0-9][a-z0-9._:-]{1,96}$`). It is only returned in the result; it is not
  stored and no clinical data is written.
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
   `source = 'system'` and `done_by_user_id = assigneeUserId`, then the existing
   recurrence writer `spawnRecurrenceFollowup`.
4. Returns `completed` or a reason (`already_done`, `no_occurrence`,
   `ambiguous_occurrence`, `wrong_assignee`, `date_mismatch`, `not_completed`,
   `foreign_series`, `no_config`, …).

The history therefore distinguishes a system transition (`source: "system"`)
from a human tick (`source: null`) and from the CalDAV sync
(`source: "caldav"`), while showing the beneficiary assignee as the person. No
payment, no new reward and no extra notification is created: the assignee
receives the points and the streak the series already provides, at most once.

### Idempotency

- `task_completions.task_id` has a UNIQUE index.
- The status change is a conditional `UPDATE` inside a transaction.
- The reward writer refuses a second net credit and applies the series cap.
- The follow-up writer creates at most one successor per completion.
- The driver is synchronous, so a replay or a second connection sees `done` and
  returns `already_done`. A simultaneous manual tick wins the same race: the
  automation does not overwrite it or book again.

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
| Native writer | `test/test-tasks-recurrence.js`, `test/test-task-completion-writers.js`, `test:task-rotations` chain | The recurrence writer was moved to `server/services/task-recurrence-writer.js`; the existing suites still pass, so the route behaviour is unchanged. |

Not proven here: that AgentOS emits the event, that the credential is configured,
that the bundle hides the history entry, or that anything closes automatically
in production. Those are the wiring and authorization items above.

## 5. Deliberately unchanged

- Display authorization, pairing and the "only the assignee may tick" rule
  (item 43).
- Videogames / item 45 branch and files.
- Adult profiles and other authorized integrations outside this scope.
- No migration was added. The binding uses the existing `sync_config` table.
- No SSH, no production database, no real data, no secrets, no grant change, no
  deployment, no job start.
