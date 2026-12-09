# Family fork: image, commit and deploy (as of 2026-12-07)

Up to 2026-11-19 the household ran images whose source was never committed. This
file records what was recoverable, how an image is built from the repository from
now on, how to check that an image matches the commit, and the rule that follows.

## Rule

**Nothing runs that is not a commit.**

- The image tag names a commit: `yuvomi-fork:<version>-<slug>-<short-sha>`, and
  the image is built with `--build-arg APP_BUILD_REVISION=<full sha>`.
- The tag in `/opt/yuvomi/docker-compose.yml` and the SHA in
  `APP_BUILD_REVISION` are the two halves of the same statement; a mismatch is a
  broken deploy, not a detail.
- No local edits, no "small patch on srv", no copy of a file into a running
  container. A fix is a commit, then an image, then a compose change.

## Image → commit, as far as it can be attributed

Evidence: `/root/backups/yuvomi-g1825-*/compose.before.yml` (the image that was
live before each deploy), `/opt/yuvomi/ROLLBACK.md`, and the image currently on
the host.

| Image tag | Commit | Evidence / state |
| --- | --- | --- |
| `yuvomi-fork:2.89.2-family` | unknown, at or after `14c83630` | compose.before of `yuvomi-g1825b-20261111T164753Z`; image no longer on the host |
| `yuvomi-fork:2.89.6-logopedia` | not committed | before `2.89.7`; image no longer on the host |
| `yuvomi-fork:2.89.7-inventory-kiosk` | not committed | `yuvomi-g1825-deploy-20261112T125036Z` (rollback line names it) |
| `yuvomi-fork:2.89.8-rdate` | `5096be3` (per ROLLBACK.md) | that commit is **not** in `newt-build/yuvomi` and not recoverable; the tree it named is part of the recovered commit below |
| `yuvomi-fork:2.89.9-docs-kiosk` | not committed | `yuvomi-g1825-docs` |
| `yuvomi-fork:2.89.10-kiosk-modules` | not committed | `yuvomi-g1825-modules` |
| `yuvomi-fork:2.89.11-pair-url` | not committed | `yuvomi-g1825-tdz` (before) |
| `yuvomi-fork:2.89.12-tdz-fix` | not committed | `yuvomi-g1825-lang` (before) |
| `yuvomi-fork:2.89.13-display-lang` | not committed | `yuvomi-g1825-logout` (before) |
| `yuvomi-fork:2.89.14-no-kiosk-logout` | not committed (built 2026-11-19, `APP_BUILD_REVISION` empty) | live image on the host; **its whole source is now in this repository** (`chore(family): recover the live tree as committed code`) |

Every not-committed row above is superseded by the recovery commit: `server/` and
`public/` extracted from the 2.89.14 image are byte-identical to that commit
apart from the fixes listed in `docs/family/live-patches.md` (locales, one em
dash, the copy list). Nothing of the live tree is missing.

What cannot be attributed any more is *which* local edit belonged to which of
2.89.6 … 2.89.13: the source snapshots of those images are gone (only 2.89.14
remained on the host) and the commit `5096be3` named in ROLLBACK.md never reached
GitHub. The feature order is documented in the backup names and matches the live
tree (`logopedia` → `inventory-kiosk` → `rdate` → `docs-kiosk` →
`kiosk-modules` → `pair-url` → `tdz-fix` → `display-lang` → `no-kiosk-logout`).

## Build from the repository (the only build that counts)

On a machine with Docker, from a clean clone of this repository:

```sh
git clone https://github.com/newt-build/yuvomi.git
cd yuvomi
git checkout <sha>                       # the commit that may go live
docker build \
  --build-arg APP_BUILD_REVISION="$(git rev-parse HEAD)" \
  --build-arg APP_VERSION_PATCH="$(git rev-list --count v2.88.0..HEAD)" \
  --build-arg APP_BUILD_TIME="$(git show -s --format=%cI HEAD)" \
  -t "yuvomi-fork:<version>-<slug>-$(git rev-parse --short HEAD)" .
```

The Dockerfile is the upstream one and needs nothing outside the repository:
`npm ci` from `package-lock.json`, `npm run build` inside the build stage
(`public/` → `dist/`, revision baked into `dist/sw.js`), `npm prune --omit=dev`,
and the runtime copies `server/`, `public/`, `dist/`, `package.json`,
`package-lock.json`, `setup.js`, `LICENSE`, `CHANGELOG.md`. The prebuilt
Logopedia bundle is committed under `public/apps/` and is on the copy list
(`scripts/build/static-files.ts`), so it travels with the image.

Runtime base is `node:24` (the live image runs Node 24.22.2).

## The version code the owner sees

Every build writes `dist/version.json` and bakes the same version into the
bundle (`scripts/build/version.ts`):

```json
{ "version": "2.88.0.41", "upstream": "2.88.0", "patch": 41,
  "builtAt": "2026-12-07T18:11:53.000Z", "revision": "5483bb1f", "patchSource": "git" }
```

`upstream` is the version in `package.json`; `patch` counts the commits since
the upstream tag `v<upstream>` (`git rev-list --count v2.88.0..HEAD`; 41 for the
base commit `5483bb1f`, one more with each commit).
The number is derived, never typed. The Docker build context has no `.git`
(`.dockerignore`), so the two derivations travel as build arguments (the command
above); without them the patch falls back to a number folded from the commit SHA
and `patchSource` says `revision` instead of `counter`. The **System sheet** shows
this code (next to a reload button); the kiosk corner no longer repeats it
(owner decision, 2026-12-09). Instead the kiosk carries an always-visible
refresh button in the bottom corner - the panel has no keyboard, and "the UI
looks old" is not something the version number told anyone. The client polls
`/version.json` (never precached, `no-store`) and still offers the reload toast
when production moves. `builtAt` is the commit timestamp or `APP_BUILD_TIME`, never `Date.now()`,
so two builds of one commit stay byte-identical.

The image tag is still free text (`2.89.18-agente-…` names a fork build, not the
upstream release); the code in `version.json` is the one the app shows and the
one to quote in a bug report.

## Verify that an image is the commit

```sh
docker inspect --format '{{json .Config.Env}}' yuvomi-fork:<tag> | grep -o 'APP_BUILD_REVISION=[^"]*'
# served by the app, no login needed:
curl -s https://family.gabry.online/sw.js | grep -o "APP_BUILD_REVISION = '[^']*'"
curl -s https://family.gabry.online/version.json
curl -s -o /dev/null -w '%{http_code}\n' https://family.gabry.online/health
```

The first two must print the same full SHA, and `version.json` must name its
short form in `revision` and the expected patch (a counter, not a date). `/health`
must answer 200 and the startup log must name the expected schema version (v294
for this commit).

## What is proven and what is not (2026-12-07)

Proven on Dev:

- `server/` and `public/` extracted from `yuvomi-fork:2.89.14-no-kiosk-logout`
  are byte-identical to the recovery commit, except the documented fixes.
- The recovered tree builds (`npm run build`) and is deterministic:
  `node scripts/check-build-determinism.mjs` → every file in `dist/` has the
  same sha256 in two independent builds of the same commit.
- The recovered tree boots with `node server/index.js` on a fresh DB, applies
  migrations up to v294 and answers `GET /health` with 200.

Not proven, and why:

- **Byte-identical image**: this Dev machine has no Docker socket (user
  `orcasvc`), so the image could not be built here. The live `/app/dist` was
  also built in a different dependency state: every hashed chunk differs from a
  fresh build of the same source (the unhashed sources are identical), so a
  rebuild from this repository reproduces the *source*, not the exact bytes of
  `dist/`. That is a build-only difference and is not chased further; it does
  not change server or public code.
- **End-to-end browser check on a paired display**: no Docker, so no container
  to pair against; the API-level display flow is covered by
  `npm run test:display-actions` and the markup by
  `npm run test:display-task-entry-points`.

## Deploy and rollback on srv (operator step, not part of the PR)

Deploy (owner only, after merge):

```sh
git clone https://github.com/newt-build/yuvomi.git /root/build/yuvomi-<sha>
cd /root/build/yuvomi-<sha> && git checkout <sha>
docker build --build-arg APP_BUILD_REVISION="$(git rev-parse HEAD)" \
  -t yuvomi-fork:<version>-<slug>-<short-sha> .
# compose: image: yuvomi-fork:<version>-<slug>-<short-sha>
docker compose -f /opt/yuvomi/docker-compose.yml up -d
curl -fsS http://127.0.0.1:<published-port>/health
```

The image carries the operator command for the legacy games import, so it can be
run inside the container (the CSV stays outside the image and is mounted
read-only for the run):

```sh
docker run --rm -v /path/games.csv:/csv/games.csv:ro \
  --env-file /opt/yuvomi/.env -v /opt/yuvomi/data:/data \
  yuvomi-fork:<version>-<slug>-<short-sha> \
  npm run import:videogames -- --file /csv/games.csv --dry-run
```

`--dry-run` writes nothing; without it the import is idempotent by title. It never
creates an `active` game: everything arrives `paused` (or `wished`) with a note
saying what it was, so the family chooses the mode and puts it in play.

Before touching compose, take the cold copy as the earlier deploys did
(`/root/backups/yuvomi-<reason>-<timestamp>/`: compose.before.yml, data copy,
sha256). Rollback:

1. Put the previous `image:` line back (today: `yuvomi-fork:2.89.14-no-kiosk-logout`,
   which stays on the host) and `docker compose up -d`.
2. **From schema 295 (videogames) a rollback always needs the data copy**:
   migration 295 raises the database to v295, and an image that does not know
   that version refuses to start (`db-newer-schema`). The old image cannot read
   the migrated database even though 295 only adds two tables, so restore the
   pre-deploy copy of `/opt/yuvomi/data` together with the image line. The DB
   key lives in `/opt/yuvomi/.env`; without it the encrypted DB does not reopen.
   (Before 295 the same rule applied only when the older image's own schema was
   lower than the deployed one; with 295 it is unconditional.)
3. Images are local only (no registry): a rollback needs the old tag to still be
   on the host, so do not prune before the new image has answered `/health`.

## CI on the fork

The fork's Actions were disabled when it was created; the PR surfaces them
(Actions → the workflows run again). Two things are fork-specific and are
documented where they live:

- `lint-baseline.json` records the fork's lint debt on the recovered code, and
  `public/apps/` (the prebuilt Logopedia bundle) is outside oxlint, like
  `public/vendor/`.
- `restore-drill.yml` skips the corpus step when the repository has **no
  published release** (a fork has none, so it has no `-corpus.db`). Once a
  release carries a corpus, the strict rule applies unchanged: half a pair or a
  release without a database is a failure.
