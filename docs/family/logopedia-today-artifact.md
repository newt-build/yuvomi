# Logopedia «Oggi»: the served artifact and its provenance (AG-52 item 42)

This note records the artifact that Yuvomi serves at `/apps/logopedia/`, how it
was built, how it is packaged, and what is *not* proven here. It replaces the
old note about the recovered `logopedia-D5DFd2bd.js` bundle: that file is gone
from this branch.

## What is served now

```
public/apps/logopedia/
  index.html                                  the artifact entry
  logopedia.html                              byte-identical alias (existing catalog URL)
  assets/logopedia-today-BkQyG0vZ.js
  assets/logopedia-today-edmcSfUn.css
  logopedia-today-manifest.json               build manifest written by the build itself
```

`logopedia.html` is an exact copy of `index.html` because the family-app
catalog stores the URL `/apps/logopedia/logopedia.html` (and the display
catalog is data, not code). Both files have the same sha256; the guard test
fails if they ever diverge. The assets are referenced relatively
(`./assets/…`), so the directory works under any same-origin path. There is no
download, no remote script and no build step at boot: the bytes are committed
and travel with the image through the existing copy list
(`scripts/build/static-files.ts`, `apps/logopedia/`, never precached).

## Provenance

| Fact | Value |
| --- | --- |
| Source repository | `newt-build/agent-os` |
| PR | #42, `[AG-52 item 42] Artefatto Logopedia Oggi riproducibile` (open at the time of packaging) |
| Built from commit | `c00de8bdb5d4cecc1904a21c8f2fc50bde3fad44` (PR head; `origin/main` was `7c7b5d15da1e…`) |
| Command | `pnpm --filter @agent-os/family-kiosk run build:logopedia-today` |
| Toolchain | Node `v22.23.2`, Vite `8.0.14`, pnpm `11.21.0` |
| Lockfile | `pnpm-lock.yaml`, sha256 `c0dc691c50a153c3d1af77c65114162a7a4507e2a2b59852f3f01cefbdf6d0ea` |
| Entry / module | `apps/family-kiosk/src/entries/logopediaToday.tsx` → `LogopediaModule` with `history: false` |
| Inputs hashed by the build | 13 versioned files (manifest `toolchain.inputs`), including the lockfile |
| Outputs | 3 files, 332644 bytes total |

Rebuild performed for this packaging (synthetic, read-only checkout, no live
data): two consecutive builds produced the same three files, and the hashes
match the ones recorded in AgentOS PR #42:

```
9815df153f7aa4795bec81210bcba5892583a08e24a2451ba29d86332d05739f  index.html (519 B)
7c4a91063a382eb66c3f2e9b4b8ce253359a3714e214e0e88497ce55be25d90b  assets/logopedia-today-BkQyG0vZ.js (321156 B)
baa0fa926d7b4fe079f1ca3c1a4943c355d492bbe8143749556d6b6ff05e9717  assets/logopedia-today-edmcSfUn.css (10969 B)
```

`logopedia-today-manifest.json` in the served directory is the manifest the
build wrote, byte for byte. It carries the source SHA, the dirty flag, the
toolchain, the 13 input hashes and the output hashes. `test:logopedia-artifact`
re-hashes the committed files against it, so a silent replacement of the
bundle is red.

## What the artifact does and does not do

- It reuses the canonical module, client, storage, contracts, engine and
  outbox. The only difference is `history: false`: no «Oggi / Date e storico»
  switch, no calendar, no «Apri date e storico», and **no**
  `GET /api/logopedia/sessions?from=…&to=…` request.
- It keeps the same-origin contract: `credentials: 'same-origin'`, the
  `yuvomi.display` cookie only, no bearer, no absolute API host. The proxy keeps
  its own today-only rule, so even a modified client cannot read history or
  another day (the server answers 403/404).
- It cannot create sessions, generate content, change permissions or reopen a
  closed session.
- The Family route `/family/logopedia` is a different target: AgentOS keeps
  `LogopediaModule` with the default `history: true` there. The CC view is
  unchanged by this packaging.

## Limits of this packaging

- **No trial image was built here.** This machine has no Docker socket
  (`docker info` → permission denied), so the "served by the final test image"
  step is declared, not executed. The bytes are on the image's copy list and
  the browser proof serves them through the same `express.static` path the
  image uses after `npm run build`; the image itself is built in CI/host.
- The AgentOS PR #42 is **open**, not merged. Its head is a candidate: if the
  merge changes the tree, or a later rebase changes the source, the artifact
  must be rebuilt and re-hashed; this packaging does not silently follow such
  a change.
- The old recovered bundle (`logopedia-D5DFd2bd.js`) is **not** reproduced byte
  for byte by this build, and that is not a regression: it had no versioned
  entry or build. This artifact is the attributable replacement.
- `public/apps/**` is excluded from the TypeScript project (like
  `public/vendor/**`) and from oxlint: it is a foreign build output. The guard
  is the manifest/hash test and the browser test, not the type checker.

## Rollback

Stop serving the new directory, or restore the previous image tag. There is no
artifact-side data and no artifact-side migration; the only schema change in
this PR is migration 297 on the task history, described in
`docs/family/logopedia-system-completion.md`.
