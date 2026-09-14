import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The repo pins this harness by tag in .sandcastle/package.json; the launcher
// runs from whatever `npm ci` last installed into .sandcastle/node_modules.
// After a bump the two drift apart until someone remembers to reinstall, and
// the loop silently runs the old harness. The launcher compares the two at
// start and reinstalls itself when they differ.

export const HARNESS_PACKAGE = "@honzapav/sandcastle-harness";
export const SANDCASTLE_PACKAGE_PATH = ".sandcastle/package.json";
const OWN_PACKAGE_JSON = fileURLToPath(new URL("../package.json", import.meta.url));

export interface HarnessInstallState {
  /** Version the repo pins (`#v1.2.3` on the git dependency), null when not pinned by a version tag. */
  pinned: string | null;
  /** Version of the harness that is running (its own package.json). */
  installed: string;
}

/** Version from a git dependency spec such as `git+https://.../sandcastle-harness.git#v0.3.2`; null for a sha, a branch or no ref. */
export function pinnedHarnessVersion(sandcastlePackageJson: unknown): string | null {
  if (typeof sandcastlePackageJson !== "object" || sandcastlePackageJson === null) return null;
  const deps = (sandcastlePackageJson as { dependencies?: Record<string, unknown> }).dependencies;
  const spec = deps?.[HARNESS_PACKAGE];
  if (typeof spec !== "string") return null;
  const m = spec.match(/#v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  return m ? m[1] : null;
}

export function installedHarnessVersion(packageJsonPath: string = OWN_PACKAGE_JSON): string {
  return String(JSON.parse(readFileSync(packageJsonPath, "utf8")).version);
}

/** Pinned vs installed for `<repoRoot>/.sandcastle`; null when the repo has no `.sandcastle/package.json` (harness run from its own checkout). */
export function harnessInstallState(repoRoot: string, ownPackageJson: string = OWN_PACKAGE_JSON): HarnessInstallState | null {
  const path = resolve(repoRoot, SANDCASTLE_PACKAGE_PATH);
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  return { pinned: pinnedHarnessVersion(parsed), installed: installedHarnessVersion(ownPackageJson) };
}

export function installIsStale(state: HarnessInstallState | null): boolean {
  return state !== null && state.pinned !== null && state.pinned !== state.installed;
}
