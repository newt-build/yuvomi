/**
 * Module: the version code of the build (Family fork)
 * Purpose: the owner has no way to tell whether the page in front of him is the
 *          release that is live or an old one from a cache (service worker, open
 *          kiosk, stale bundle). Every build therefore writes `version.json`
 *          with a version that names exactly what it contains, and the client
 *          compares its OWN version (baked in at build time) with the one the
 *          server now answers.
 *
 * THE CRITERION. `version` is `<upstream>.<patch>`:
 *   - upstream = the version of `package.json` (the upstream Yuvomi release the
 *     tree is based on, today 2.88.0; it does not change with every fork commit);
 *   - patch = the number of commits since the upstream tag `v<upstream>`
 *     (`git rev-list --count v2.88.0..HEAD`). Monotonic, derived, never typed by
 *     hand: a new commit is a new patch.
 * The Docker build context deliberately has no `.git` (`.dockerignore`), so the
 * counter cannot be read there. The documented image build passes it explicitly
 * as `APP_VERSION_PATCH="$(git rev-list --count v2.88.0..HEAD)"`; without that
 * value (a plain `docker build`, the determinism harness, a `git archive` tree)
 * the patch falls back to a number folded from the commit SHA - still automatic
 * and stable for the same revision, just not the commit counter. `patchSource`
 * in the file says which of the two produced the number.
 *
 * `builtAt` is never `Date.now()`: the build must be byte-identical for the same
 * source (scripts/check-build-determinism.mjs). It comes from APP_BUILD_TIME,
 * SOURCE_DATE_EPOCH, or the commit date, in that order.
 *
 * Abhaengigkeiten: node:child_process (git), node:fs, vite (Typen)
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Plugin } from 'vite';

/** The file the client fetches; served from dist/ and never precached. */
export const VERSION_FILE = 'version.json';

/**
 * How the patch number was produced: `counter` = commits since the upstream
 * tag (read from git here, or handed in by the image build as
 * APP_VERSION_PATCH - the same number either way, so two builds of one commit
 * write the same file); `revision` = folded from the commit SHA when no
 * history exists in the build context.
 */
export type PatchSource = 'counter' | 'revision';

export interface VersionInfo {
  /** `<upstream>.<patch>`, e.g. `2.88.0.41`. */
  version: string;
  /** The upstream release from package.json, e.g. `2.88.0`. */
  upstream: string;
  patch: number;
  /** ISO timestamp of the commit, not of the machine that ran the build. */
  builtAt: string;
  /** Short commit SHA (8 characters), `unknown` without git and without env. */
  revision: string;
  patchSource: PatchSource;
}

/** The token Vite replaces in the client bundle (`public/utils/app-version.js`). */
export const APP_VERSION_TOKEN = '__YUVOMI_APP_VERSION__';

const RELEASE = /^\d+\.\d+\.\d+$/;
const SAFE_REVISION = /^[A-Za-z0-9._-]{1,80}$/;

/** A git command's trimmed stdout, or null when git is missing or fails. */
export function gitOutput(repoRoot: string, args: readonly string[]): string | null {
  const run = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 20 });
  if (run.status !== 0 || run.error) return null;
  const text = run.stdout.trim();
  return text || null;
}

/**
 * A stable number for a revision, used when the commit count cannot be read
 * (no `.git` in the image build context, `git archive`, shallow checkout).
 * Six hex digits folded to six decimal digits: stable per commit and small
 * enough to read; `2.88.0.538747` for `5483bb1f...`.
 * @param revision
 */
export function revisionPatch(revision: string): number {
  const hex = String(revision).replace(/[^0-9a-f]/gi, '').slice(0, 6);
  if (hex.length < 6) return 0;
  return Number.parseInt(hex, 16) % 1_000_000;
}

/**
 * Pick the patch number. An explicit value wins (the documented image build),
 * then the commit counter since the upstream tag, then the revision fallback.
 * @param inputs
 */
export function choosePatch({ envPatch, commitCount, revision }: {
  envPatch?: string | undefined;
  commitCount?: number | null | undefined;
  revision: string;
}): { patch: number; source: PatchSource } {
  const fromEnv = String(envPatch ?? '').trim();
  if (/^\d+$/.test(fromEnv)) return { patch: Number(fromEnv), source: 'counter' };
  if (Number.isInteger(commitCount) && Number(commitCount) >= 0) {
    return { patch: Number(commitCount), source: 'counter' };
  }
  return { patch: revisionPatch(revision), source: 'revision' };
}

/** The short form used in the file and the UI: 8 characters of the SHA. */
export function shortRevision(revision: string): string {
  const clean = String(revision ?? '').trim();
  if (!SAFE_REVISION.test(clean)) return 'unknown';
  return clean.length > 8 ? clean.slice(0, 8) : clean;
}

/** `builtAt` from the environment, else SOURCE_DATE_EPOCH. Null when neither is usable. */
export function builtAtFromEnv(env: NodeJS.ProcessEnv): string | null {
  const explicit = String(env.APP_BUILD_TIME ?? '').trim();
  if (explicit) {
    const time = Date.parse(explicit);
    if (Number.isFinite(time)) return new Date(time).toISOString();
  }
  const epoch = String(env.SOURCE_DATE_EPOCH ?? '').trim();
  if (/^\d+$/.test(epoch)) return new Date(Number(epoch) * 1000).toISOString();
  return null;
}

/** The commit counter since the upstream tag, or null when it cannot be trusted. */
export function commitCountSinceTag(repoRoot: string, upstream: string, git: (args: readonly string[]) => string | null = (args) => gitOutput(repoRoot, args)): number | null {
  // A shallow clone has only part of the history; `rev-list --count` would
  // return a small, environment-dependent number. Never use it there.
  if (git(['rev-parse', '--is-shallow-repository']) === 'true') return null;
  const tag = `v${upstream}`;
  if (!git(['rev-parse', '--verify', `refs/tags/${tag}`])) return null;
  const count = git(['rev-list', '--count', `${tag}..HEAD`]);
  return count && /^\d+$/.test(count) ? Number(count) : null;
}

/**
 * Everything `version.json` needs, from the checkout and the environment.
 * Inputs are injectable so the test can drive every branch without a temp repo.
 * @param repoRoot
 * @param env
 * @param deps
 */
export function readVersionInfo(repoRoot: string, env: NodeJS.ProcessEnv = process.env, deps: {
  git?: (args: readonly string[]) => string | null;
} = {}): VersionInfo {
  const git = deps.git ?? ((args: readonly string[]) => gitOutput(repoRoot, args));
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: string };
  const upstream = String(pkg.version ?? '').trim();
  if (!RELEASE.test(upstream)) {
    throw new Error(`[yuvomi:version] package.json version ${JSON.stringify(upstream)} is not a release`);
  }
  const revisionFull = String(env.APP_BUILD_REVISION ?? '').trim() || git(['rev-parse', 'HEAD']) || 'unknown';
  const revision = shortRevision(revisionFull);

  const commitCount = commitCountSinceTag(repoRoot, upstream, git);
  const { patch, source } = choosePatch({ envPatch: env.APP_VERSION_PATCH, commitCount, revision: revisionFull });

  const builtAt = builtAtFromEnv(env)
    ?? (() => {
      const date = git(['show', '-s', '--format=%cI', 'HEAD']);
      return date && Number.isFinite(Date.parse(date)) ? new Date(Date.parse(date)).toISOString() : '';
    })();

  return {
    version: `${upstream}.${patch}`,
    upstream,
    patch,
    builtAt,
    revision,
    patchSource: source,
  };
}

/** The bytes of `dist/version.json`. Sorted keys and a trailing newline: deterministic. */
export function renderVersionFile(info: VersionInfo): string {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(info.version)) {
    throw new Error(`[yuvomi:version] ${JSON.stringify(info.version)} is not <upstream>.<patch>`);
  }
  const ordered: Record<string, string | number> = {
    version: info.version,
    upstream: info.upstream,
    patch: info.patch,
    builtAt: info.builtAt,
    revision: info.revision,
    patchSource: info.patchSource,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * Writes `version.json` next to the built app and tells Vite the version, so
 * the shell can show the version it was LOADED with (not the one the server has
 * now - comparing those two is the whole point).
 * @param outDirFallback
 * @param info
 */
export function versionPlugin(outDirFallback: string, info: VersionInfo): Plugin {
  return {
    name: 'yuvomi:version',
    apply: 'build',
    config() {
      return { define: { [APP_VERSION_TOKEN]: JSON.stringify(info.version) } };
    },
    writeBundle(options) {
      const outDir = options.dir ? String(options.dir) : outDirFallback;
      mkdirSync(outDir, { recursive: true });
      writeFileSync(join(outDir, VERSION_FILE), renderVersionFile(info));
    },
  };
}
