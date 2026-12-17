import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The repo pins this harness by tag in .sandcastle/package.json; the launcher
// runs from whatever `npm ci` last installed into .sandcastle/node_modules.
// After a bump the two drift apart until someone remembers to reinstall, and
// the loop silently runs the old harness. The launcher compares the two at
// start and reinstalls itself when they differ.
//
// With `harnessUpdates: "latest"` (the default) the pin is only the floor:
// the launcher also installs the newest release tag of the harness repo when
// it is newer than the running copy, without touching the repo's files.

export const HARNESS_PACKAGE = "@honzapav/sandcastle-harness";
export const SANDCASTLE_DIR = ".sandcastle";
export const SANDCASTLE_PACKAGE_PATH = ".sandcastle/package.json";
/** Where npm puts this package inside a repo's `.sandcastle`. */
export const INSTALLED_PACKAGE_JSON = `.sandcastle/node_modules/${HARNESS_PACKAGE}/package.json`;
/** The launcher of the installed copy, which a re-exec after a reinstall hands over to. */
export const INSTALLED_LAUNCHER = ".sandcastle/node_modules/.bin/sandcastle-loop";
const OWN_PACKAGE_JSON = fileURLToPath(new URL("../package.json", import.meta.url));

export interface HarnessInstallState {
  /** Version the repo pins (`#v1.2.3` on the git dependency), null when not pinned by a version tag. */
  pinned: string | null;
  /** The git dependency without its ref (`git+https://.../sandcastle-harness.git`), null when there is none. */
  source: string | null;
  /** Version of the harness that is running (its own package.json). */
  installed: string;
  /**
   * Whether the running copy is the one under `.sandcastle/node_modules`. A
   * harness checkout driving a repo directly is not governed by that repo's
   * pin and is never reinstalled.
   */
  runningFromInstall: boolean;
}

/** Version from a git dependency spec such as `git+https://.../sandcastle-harness.git#v0.3.2`; null for a sha, a branch or no ref. */
export function pinnedHarnessVersion(sandcastlePackageJson: unknown): string | null {
  const spec = harnessSpec(sandcastlePackageJson);
  if (spec === null) return null;
  const m = spec.match(/#v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  return m ? m[1] : null;
}

function harnessSpec(sandcastlePackageJson: unknown): string | null {
  const deps = (sandcastlePackageJson as { dependencies?: Record<string, unknown> } | null)
    ?.dependencies;
  const spec = deps?.[HARNESS_PACKAGE];
  return typeof spec === "string" ? spec : null;
}

/** The git dependency without its ref; null when the harness is not a `git+` dependency. */
export function harnessSource(sandcastlePackageJson: unknown): string | null {
  const spec = harnessSpec(sandcastlePackageJson);
  if (spec === null || !spec.startsWith("git+")) return null;
  return spec.replace(/#.*$/, "");
}

/** Negative, zero or positive as `a` is older than, equal to or newer than `b` (release versions, `X.Y.Z`). */
export function compareVersions(a: string, b: string): number {
  const pa = versionParts(a);
  const pb = versionParts(b);
  const differs = pa.findIndex((n, k) => n !== pb[k]);
  return differs === -1 ? 0 : pa[differs] - pb[differs];
}

function versionParts(version: string): number[] {
  return version
    .split(".")
    .slice(0, 3)
    .map((n) => Number.parseInt(n, 10));
}

/** Highest release version among `git ls-remote --tags` lines (`<sha>\trefs/tags/vX.Y.Z`); pre-releases are skipped. */
export function latestReleaseVersion(lsRemoteOutput: string): string | null {
  const versions = [...lsRemoteOutput.matchAll(/\trefs\/tags\/v(\d+\.\d+\.\d+)$/gm)].map(
    (m) => m[1],
  );
  return versions.sort(compareVersions).at(-1) ?? null;
}

/**
 * What the launcher's own package is on disk right now: the text of its
 * package.json, or null while it cannot be read. A launcher remembers it when
 * it loads; a different answer later means another start replaced the install
 * and this process is the old code over the new files.
 */
export function launcherIdentity(packageJsonPath: string = OWN_PACKAGE_JSON): string | null {
  try {
    return readFileSync(packageJsonPath, "utf8");
  } catch {
    return null;
  }
}

export function installedHarnessVersion(packageJsonPath: string = OWN_PACKAGE_JSON): string {
  return String(JSON.parse(readFileSync(packageJsonPath, "utf8")).version);
}

function samePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Pinned vs installed for `<repoRoot>/.sandcastle`; null when the repo has no
 * `.sandcastle/package.json`. `ownPackageJson` is the running copy's; after a
 * reinstall the launcher asks again with the installed copy's path, since the
 * running one is by then the old version's file.
 */
export function harnessInstallState(
  repoRoot: string,
  ownPackageJson: string = OWN_PACKAGE_JSON,
): HarnessInstallState | null {
  const path = resolve(repoRoot, SANDCASTLE_PACKAGE_PATH);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  return {
    pinned: pinnedHarnessVersion(parsed),
    source: harnessSource(parsed),
    installed: installedHarnessVersion(ownPackageJson),
    runningFromInstall: samePath(ownPackageJson, resolve(repoRoot, INSTALLED_PACKAGE_JSON)),
  };
}

export type HarnessUpdates = "latest" | "pin";

/**
 * True when the repo's install has to be reinstalled from the lockfile: with
 * `pin`, when the pin names a version tag other than the one running; with
 * `latest`, only when the running version is older than the pin, since a
 * newer release installed on top of the pin is the point.
 */
export function installIsStale(
  state: HarnessInstallState | null,
  updates: HarnessUpdates,
): boolean {
  const order = installedVsPin(state) ?? 0;
  return updates === "pin" ? order !== 0 : order < 0;
}

/** compareVersions(installed, pinned) for the repo's own install pinned by a version tag, otherwise null. */
function installedVsPin(state: HarnessInstallState | null): number | null {
  if (state?.runningFromInstall !== true || state.pinned === null) return null;
  return compareVersions(state.installed, state.pinned);
}

/** Whether the launcher looks for a newer release: `latest`, running from the repo's install, from a git source. */
export function followsLatestRelease(
  state: HarnessInstallState | null,
  updates: HarnessUpdates,
): state is HarnessInstallState & { source: string } {
  return (
    updates === "latest" && state !== null && state.runningFromInstall && state.source !== null
  );
}

/** The log line for a failed `git ls-remote` of the release tags, with git's last error line or the spawn error. */
export function releaseListFailure(stderr: string | null | undefined, error?: Error): string {
  const lines = String(stderr ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const reason = lines.at(-1) ?? error?.message;
  const detail = reason ? ` (${reason})` : "";
  return `Could not list harness releases${detail}; staying on the installed version.`;
}

const RELEASE_CHECK_TIMEOUT_MS = 60_000;

/**
 * The commit of release tag `v<version>` when the harness repo's default
 * branch contains it, otherwise null. A tag can be pushed by whoever can
 * write to the repo; the default branch moves only through merged pull
 * requests, so only a release that is part of it is installed. The history
 * is fetched without trees into a temporary repo.
 */
export function releaseCommitOnDefaultBranch(url: string, version: string): string | null {
  const dir = mkdtempSync(join(tmpdir(), "sandcastle-release-"));
  const git = (args: string[]): string | null => {
    const result = spawnSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: RELEASE_CHECK_TIMEOUT_MS,
    });
    return result.status === 0 ? result.stdout.trim() : null;
  };
  try {
    if (git(["init", "--quiet", "--bare"]) === null) return null;
    const tag = `refs/tags/v${version}`;
    const fetched = git([
      "fetch",
      "--quiet",
      "--no-tags",
      "--filter=tree:0",
      url,
      "+HEAD:refs/heads/default",
      `+${tag}:${tag}`,
    ]);
    if (fetched === null) return null;
    const commit = git(["rev-parse", "--verify", "--quiet", `${tag}^{commit}`]);
    if (!commit) return null;
    return git(["merge-base", "--is-ancestor", commit, "refs/heads/default"]) === null
      ? null
      : commit;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
