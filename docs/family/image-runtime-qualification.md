# Qualifying the Family image's runtime stage (AG-52 item 42)

Status: **non-promoting qualification harness.** It builds the Dockerfile's
runtime stage on a CI runner only, starts it with synthetic databases and a
synthetic AgentOS, and checks what is actually served. It pushes nothing, tags
nothing, signs nothing, uses no secret and never touches `srv`. It is **not** a
release approval, not a receiver mount and not an end-to-end proof.

Branch: `qual/ag52-image-runtime`, based on the verified #2 tip
`7b5bbd012a79d43c4ca3ea9365a9bc6e7de2fdbe`. #2 and the transport branch
(`1233222b`) are not modified; the transport is not part of this image run
because it is, by design, not mounted.

## What runs

`.github/workflows/qual-image-runtime.yml` (`workflow_dispatch` only, permissions
`contents: read`):

1. **Exact tip.** `SOURCE_SHA=$(git rev-parse HEAD)`; the image is built with
   `--build-arg APP_BUILD_REVISION=$SOURCE_SHA`, so `dist/sw.js` carries the
   commit the run qualifies.
2. **Build without publishing.** `docker build -t qual-yuvomi:$SOURCE_SHA .` —
   the default target is the runtime stage. No `docker login`, no push, no tag,
   and the image is removed at the end.
3. **Served bytes.** `sha256sum` inside the image for `/app/dist/apps/logopedia/*`
   and `/app/public/apps/logopedia/*` must equal the committed artifact hashes
   from the checkout (index/alias/JS/CSS), and `dist/sw.js` must carry
   `APP_BUILD_REVISION = '$SOURCE_SHA'`.
4. **Upgrade inside the image.** Two synthetic databases built from the checked
   migrations (`test/qual/logopedia-image-db.mjs`): schema 296 (Videogames 295,
   Agente 296, an `agent` profile, a game + rating, a task + completion without
   `reference`) and schema 297. Each is mounted and the container is started; the
   log must say `Schema v297`; a check executed **inside the image**
   (`test/qual/logopedia-image-db-check.mjs`) asserts: newest migration 297,
   295/296/297 exactly once, `reference` column present, the `agent` profile and
   the game/rating intact, no `foreign_key_check` violations, and the old
   completion row either keeps `NULL` (296 case — no backfill) or its value
   (297 case).
5. **Synthetic Oggi in the image.** A real container is started with
   `FAMILY_LOGOPEDIA_API` pointing at a fixture AgentOS on runner loopback
   (`--network host`, so no interface is exposed). The driver does a real
   `auth/setup`, login, display creation, pairing code and pairing, then Chromium
   at 390×844 loads the artifact served by the image:
   - exactly one `date` parameter per Oggi load, the Europe/Rome day;
   - parent choice + start render the exercise (`Lista di Comandi`,
     `Riscaldamento`), progress is written, the completion happens once, and a
     reload restores the completed session from the fixture;
   - **zero** history requests and no history control;
   - the server still answers `403` for history and `404` for another day to a
     direct `fetch` with the same display cookie, while today's progress is `200`;
   - no `Authorization` header and no adult `yuvomi.sid` cookie in the browser;
   - the fixture upstream saw only today/progress/complete, always with the
     service token.

Everything is synthetic: fixture users, one fixture session, an in-memory
upstream. No real household data, no AgentOS, no live endpoint.

## Result of the qualification run

- Run: [47959146972](https://github.com/newt-build/yuvomi/actions/runs/47959146972) — `success`.
- Qualified source tip: **`67f06218bdd0cdbee769a2589720d5fb2f2c5348`** on
  `qual/ag52-image-runtime` (docs-only commits after it do not change the built
  tree under `public/`).
- Local image id (never pushed, removed at the end):
  `sha256:bb24f060ad27189c71f69d1333efaab5335d1177a9340da38f7d66fc967ebe2d`,
  built with `APP_BUILD_REVISION=67f06218…`, and `dist/sw.js` inside the image
  reported exactly that revision.
- Served artifact hashes inside the image (`/app/dist` and `/app/public`, eight
  files, four distinct values) equal the committed ones:
  `9815df15…` (index.html = logopedia.html), `7c4a9106…` (JS), `baa0fa92…` (CSS).
- Upgrade in the image: the synthetic 296 database started once as
  `Schema v297`, migrations `295,296,297` each exactly once, `reference` column
  present, the `agent` profile and the game/rating intact, the old completion row
  kept `reference = null` (no backfill), `foreign_key_check` empty. The
  synthetic 297 database started without re-running migrations and kept its
  `logopedia:sess-qual-db` reference.
- Synthetic Oggi in Chromium (390×844) against the running image: `ok: true`,
  33 steps, exercise rendered, **32 progress writes**, **exactly 1 completion**,
  **0 history requests**, no history control, only the `yuvomi.display` cookie,
  73 upstream calls all carrying the service token. History `403` and another day
  `404` were asserted from inside the page; today's progress stayed `200`.

## What this still does not prove

- The real AgentOS outbox/emitter and service credential (#43) — not implemented
  and not authorized.
- The private transport between the two containers (Yuvomi `1233222b`) — the
  design is written down, the topology is unverified, and nothing is mounted.
- A real multi-arch image, a registry/tag, a deploy, or the live kiosk.
- The PostgreSQL schema-only plan for AgentOS.

The Family slot therefore stays on hold: this run only closes the gap "what the
runtime stage really serves", not the wiring.

## Reproduce locally

```sh
# with a local build of dist/ (no Docker):
DB_PATH=/tmp/qual/yuvomi.db SESSION_SECRET=… DB_ENCRYPTION_AUTO_KEY=false \
  TZ=Europe/Rome FAMILY_LOGOPEDIA_API=http://127.0.0.1:9099 \
  FAMILY_LOGOPEDIA_TOKEN=qual-fixture-service-token-0123456789 \
  PORT=3100 BIND_ADDRESS=127.0.0.1 node server/index.js &
QUAL_BASE=http://127.0.0.1:3100 node test/qual/logopedia-image-driver.mjs

# the database fixtures and the in-image check:
node test/qual/logopedia-image-db.mjs /tmp/qual/db296 296
QUAL_APP_DIR=$PWD QUAL_EXPECT_REFERENCE='' DB_PATH=/tmp/qual/db296/yuvomi.db \
  node test/qual/logopedia-image-db-check.mjs
```
