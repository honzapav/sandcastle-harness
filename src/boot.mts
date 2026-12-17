import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// When this machine last booted, for `status`: a run whose supervisor (or
// launcher) started before that did not end by itself, the machine went
// down under it.

export interface Boot {
  /** The last boot, in ms since the epoch; undefined when it cannot be read. */
  bootedAt(): number | undefined;
  /** Linux's boot id, which the start times of processes there carry (update-lock.mts, processStartedAt). */
  bootId(): string | undefined;
}

/** `sysctl -n kern.boottime` (macOS): `{ sec = 1765353600, usec = 52133 } …`. */
export function bootFromSysctl(text: string): number | undefined {
  const sec = /\bsec = (\d+)/.exec(text)?.[1];
  return sec === undefined ? undefined : Number(sec) * 1000;
}

/** The `btime` line of /proc/stat (Linux). */
export function bootFromProcStat(text: string): number | undefined {
  const sec = /^btime (\d+)$/m.exec(text)?.[1];
  return sec === undefined ? undefined : Number(sec) * 1000;
}

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

export function systemBoot(): Boot {
  if (process.platform === "linux")
    return {
      bootedAt: () => bootFromProcStat(readText("/proc/stat") ?? ""),
      bootId: () => readText("/proc/sys/kernel/random/boot_id")?.trim() || undefined,
    };
  return {
    bootedAt: () =>
      bootFromSysctl(
        spawnSync("/usr/sbin/sysctl", ["-n", "kern.boottime"], { encoding: "utf8", timeout: 5000 })
          .stdout ?? "",
      ),
    bootId: () => undefined,
  };
}

const LINUX_STARTED = /^([0-9a-f-]+):\d+$/;

/**
 * Whether a process that started at `started` (as processStartedAt writes
 * it), or a launch at `launchedAt` (ISO), was before the last boot; null when
 * it cannot be told.
 */
export function startedBeforeBoot(
  started: string | null | undefined,
  launchedAt: string | null | undefined,
  boot: Boot,
): boolean | null {
  const linux = started ? LINUX_STARTED.exec(started) : null;
  if (linux) {
    const id = boot.bootId();
    return id === undefined ? null : linux[1] !== id;
  }
  const at = Date.parse(started || launchedAt || "");
  const booted = boot.bootedAt();
  if (Number.isNaN(at) || booted === undefined) return null;
  return at < booted;
}
