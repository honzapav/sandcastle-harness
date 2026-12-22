import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_TRAILER, originTip, type PushGit, pushGit, TAKEN_OVER } from "./wip.mts";

// What becomes of a backup branch (wip.mts) once its work was laid back into
// a run's clone (restore.mts). It is deleted only when origin's batch branch
// is seen to hold what the backup holds: that the run made commits of its own
// since says nothing about the saved work. A backup without that proof stays
// on origin. When the run left nothing behind, the work had its turn: a commit
// on top of the backup says so, and no later run lays it back again.
//
// Everything is read from origin into an empty git dir of the host's own.

export interface SettleOptions {
  hostRepo: string;
  /** The batch branch the work belongs to. */
  branch: string;
  /** The backup branches that were laid back. */
  refs: string[];
  /** The run left nothing of the work behind: a backup that is not proven is not laid back again. */
  retire: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface Settled {
  /** Origin's batch branch holds all of it. */
  landed: string[];
  /** Not proven; it stays and is not laid back again. */
  takenOver: string[];
  /** Not proven; it stays as it is. */
  kept: string[];
}

/** Sorts the backups by what origin says of them. Throws when origin cannot be read; deletes nothing. */
export function settleBackups(o: SettleOptions): Settled {
  const temp = mkdtempSync(join(tmpdir(), "sandcastle-backups-"));
  try {
    const g = pushGit(o, temp);
    const settled: Settled = { landed: [], takenOver: [], kept: [] };
    const tip = fetchTip(g, o.branch);
    for (const ref of o.refs) {
      const sha = fetchTip(g, ref);
      if (sha === undefined) continue;
      if (tip !== undefined && holds(g, tip, sha)) settled.landed.push(ref);
      else if (o.retire && takeOver(g, ref, sha)) settled.takenOver.push(ref);
      else settled.kept.push(ref);
    }
    return settled;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function fetchTip(g: PushGit, branch: string): string | undefined {
  const sha = originTip(g, `refs/heads/${branch}`);
  if (sha !== undefined) g.remote("fetch", "--quiet", "--no-tags", g.url, sha);
  return sha;
}

const RAW = ["-r", "-z", "--raw", "--no-renames", "--no-abbrev"];

/** The changes in raw diff output, each as the file's mode, content and path after it. */
const changesIn = (raw: string): string[] =>
  [...raw.matchAll(/:\d{6} (\d{6}) [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*\0([^\0]+)\0/g)].map(
    ([, mode, content, path]) => `${mode} ${content} ${path}`,
  );

/**
 * Whether the branch at `tip` holds every change the backup has over their
 * common commit: each file, with exactly this content, is what some commit of
 * the branch made of it.
 */
function holds(g: PushGit, tip: string, backup: string): boolean {
  try {
    const base = g.git("merge-base", tip, backup);
    const saved = changesIn(g.git("diff-tree", ...RAW, base, backup));
    const onBranch = new Set(changesIn(g.git("log", "-m", "--format=", ...RAW, `${base}..${tip}`)));
    return saved.every((change) => onBranch.has(change));
  } catch {
    return false;
  }
}

/** A commit on top of the backup, its files unchanged; false when origin did not take it. */
function takeOver(g: PushGit, ref: string, sha: string): boolean {
  const message = `Laid back into a later run\n\n${BACKUP_TRAILER}: ${TAKEN_OVER}`;
  try {
    const commit = g.git("commit-tree", `${sha}^{tree}`, "-p", sha, "-m", message);
    g.remote("push", "--quiet", g.url, `${commit}:refs/heads/${ref}`);
    return true;
  } catch {
    return false;
  }
}
