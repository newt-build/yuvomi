# Private transport for the Logopedia completion intake (AG-52 item 42)

Status: **fixture-qualified component, not a deployed listener.** The module
`server/services/logopedia-completion-transport.js` mounts the existing
`logopedia-completion-intake.js` on a **local Unix socket**; only a test starts
it, `start()` throws unless `enabled: true`, and no server file imports it. There
is no TCP port, no Traefik route, no public URL, no credential in the repository
and no live contact. This note records the contract, the isolation proof, and the
minimum production control a later, separately authorized slice must supply.

The dependent PR is stacked on Yuvomi #2 (`family/ag-52-logopedia-today`,
`7b5bbd01`); it adds files only and changes neither #2's migration 297, nor the
Oggi bundle, nor the intake's non-mount guard.

## 1. The one path

```
POST /v1/logopedia/completion          (exactly this path, POST only)
Authorization: Bearer <service credential>
Content-Type: application/json

{ "reference": "<opaque>", "occurredOn": "YYYY-MM-DD", "completed": true }
```

Everything else is refused before the body is read: unknown path `404`, wrong
method `405` (+ `Allow: POST`), non-JSON content type `415`, missing/wrong
bearer `401`. The bearer is compared in constant time; the credential is never
accepted from the query string or a cookie. Body size is capped (8 KiB default,
`413` beyond it), the body is read only after the identity check, and a stalled
body is dropped **without an HTTP response** (a sender sees a network timeout,
and no effect happened because the intake runs only on a complete body).

The response is a **redacted receipt**: `200 {status:"completed", reference}`
only with the reference the receiver stored, or `200 {status:"already_done"}`
with no reference (a manual tick or a replay is not re-attributed; no cause or
reference is invented). 4xx answers carry `{status:"refused", reason}`, `503`
carries `{status:"disabled", reason:"intake_disabled"}`, `502` carries
`{status:"retry", reason:"internal"}`. No task id, beneficiary, title, points or
session content ever crosses the boundary.

## 2. Status map, aligned with the sender design (AgentOS #43)

| Answer | Sender receipt (per #43) | Meaning |
| --- | --- | --- |
| `200 completed` | `delivered` (definitive) | occurrence closed exactly once |
| `200 already_done` | `delivered` (definitive) | replay, or already closed manually; no new credit, no invented reference |
| `400` invalid payload | `refused` | the body is not the contract |
| `401` unauthenticated | `refused` | wrong/missing machine credential |
| `409 no_config` | `refused` | binding missing; activation gate, not a success |
| `413` / `415` / `404` / `405` | `refused` | transport misuse, definitive |
| `422 <reason>` | `refused` | authoritative but no effect: `date_mismatch`, `no_occurrence`, `ambiguous_occurrence`, `wrong_assignee`, `no_series`, `not_a_series`, `not_completed`, `foreign_series` |
| `503 intake_disabled` | activation gate | never treated as delivered, never silently retried |
| `502 retry` | retry (bounded/backoff) | infrastructure or unknown outcome; the same `reference` is retried |
| no response (timeout/reset) | retry | no effect; the intake did not run, and a retry of a committed event returns `already_done` |

There is deliberately **no 2xx** for a wrong day, an unknown outcome, a disabled
intake or an ambiguous occurrence: those are exactly the cases where a sender
must not record "delivered".

## 3. What the fixture proves (all synthetic, no live data)

`test:logopedia-completion-transport` (14 tests, real Unix socket, in-memory DB):

- socket file only, mode `0660`, inside a temp directory; `server.address()` is
  a path, never a port; exactly one path and only POST;
- 401 before body for missing/wrong/equal-length-wrong/query/cookie, including
  with invalid JSON and a huge declared `Content-Length`;
- disabled: `start()` rejects without a socket file; a disabled intake answers
  `503` and writes nothing;
- `200 completed`: one credit, `source=system`, `user_id` = beneficiary,
  `done_by=null`, `reference` stored, one successor, receipt keys exactly
  `status` + `reference`;
- replay: `200 already_done`, one credit, one row, one successor, no reference;
- manual first: `200 already_done`, the human row keeps `source=null` and
  `reference=null`, one credit;
- wrong day (yesterday/tomorrow), wrong assignee, ambiguous occurrence,
  `completed:false`, missing binding, forbidden field, oversize, wrong content
  type, invalid JSON: correct 4xx and **no effect**;
- `502` from a synthetic write failure leaves no half state, the retry completes
  exactly once; a request whose response is lost and a body timeout produce no
  second credit;
- observation hook sees only `{status, outcome}`, never body, token or
  reference; no CORS headers, no `Set-Cookie`, cookie-only requests are 401.

Limits: this does not prove a cross-container socket, SELinux, a real
credential, the AgentOS outbox/sender, or any live delivery. The module is not
mounted; `test:logopedia-intake-unmounted` still guards the intake and no route
was added.

## 4. Minimum production control (to be authorized, not done here)

Topology is **not assumed**: "same srv" does not imply a shared mount, a
shared UID or a reachable path. One of the two options below must be verified on
the host by the owner before any activation.

### Option A — Unix socket over a dedicated bind mount (preferred here)

| Item | Minimum |
| --- | --- |
| Directory | `/run/yuvomi-logopedia` (tmpfs or a dedicated volume), `root:yuvomi-completion 0750` |
| Socket | `/run/yuvomi-logopedia/completion.sock`, created by the Yuvomi process, `0660`, owner `yuvomi`, group `yuvomi-completion` |
| Mount | that directory bind-mounted **only** into the Yuvomi container (rw) and the AgentOS API container (rw); nothing else, no home/root paths, no docker socket |
| UID/GID | Yuvomi runs as its normal non-root service user; the AgentOS API service user is the only member of `yuvomi-completion`; no root, no `privileged`, no `user: root` |
| SELinux | on enforcing hosts, label the directory `container_file_t` (or the container policy's equivalent) and use `:z`/`:Z` consistently for both mounts; verify with `ls -Z` and a denied-then-allowed write |
| Credential | Yuvomi verifier loaded from its secret/env (`LOGOPEDIA_COMPLETION_TOKEN`, hashed at rest if stored); AgentOS token in its own secret; equal only at runtime; rotation = new value on both sides, old revoked |
| Revocation | stop the sender, revoke the token in Yuvomi, close the socket, remove the mount; no data rollback |
| Exposure | no TCP, no Traefik label, no docker network alias, no published port; the socket is the only route |

If a bind mount is not acceptable, Option B is a private Docker network with the
same single path and mTLS or a bearer — but it must be a reviewed, separate
decision; this component does not assume it.

### Not allowed

root or a root-owned process, human credentials (admin/member/display/kiosk),
`family_role=agent` as authentication, admin or kiosk tokens, a public or
Traefik route, a shared volume broader than the one directory, logging bodies,
tokens or session/task details.

## 5. Activation / stop / revocation order (proposal, nothing executed)

1. Owner verifies the mount or network path, the UID/group membership, SELinux
   and the credential storage on the host (synthetic probe, no family data).
2. Owner constructs the transport with `enabled: true` and the token from the
   secret; it is the only component that reaches the intake.
3. AgentOS sender (§#43 outbox) is enabled separately, after its own gate.
4. Observe one real day: `completed`/`already_done` only, no `422` for the real
   binding, one credit/reference.
5. **Stop** = disable the sender and revoke the token (instant, no data
   rollback); the socket can stay closed. **Rollback of versions** follows #2's
   runbook (previous image + pre-update backup; the previous build refuses a 297
   database). No blind restore, no backfill.

## 6. Gate

The Family slot stays closed until (a) the AgentOS canonical writer and outbox
exist and are proven at their own boundary (#43), (b) the owner authorizes and
verifies this private transport on the real topology with a machine credential,
and (c) the single writer receives the explicit go. Until then this PR is a
test-only component: no listener, no route, no credential, no live effect.
