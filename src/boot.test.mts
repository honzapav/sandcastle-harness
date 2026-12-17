import assert from "node:assert/strict";
import { test } from "node:test";
import { type Boot, bootFromProcStat, bootFromSysctl, lastSignBeforeBoot } from "./boot.mts";

const BOOTED = Date.parse("2026-12-10T08:00:00.000Z");
const boot = (over: Partial<Boot> = {}): Boot => ({
  bootedAt: () => BOOTED,
  bootId: () => "1f6c-0002",
  ...over,
});

test("a run whose last sign of life is before the machine's last boot: the machine went down under it", () => {
  // Linux: the supervisor's start time names the boot it lived in.
  assert.equal(lastSignBeforeBoot("1f6c-0001:4711", null, boot()), true);
  assert.equal(lastSignBeforeBoot("1f6c-0002:4711", null, boot()), false);
  // Elsewhere: the last sign of life against the boot time; what ps printed is not read.
  const before = new Date(BOOTED - 3_600_000).toString().slice(0, 24);
  assert.equal(lastSignBeforeBoot(before, "2026-12-11T08:00:00.000Z", boot()), false);
  assert.equal(lastSignBeforeBoot(null, "2026-12-09T08:00:00.000Z", boot()), true);
  assert.equal(lastSignBeforeBoot(null, "2026-12-11T08:00:00.000Z", boot()), false);
});

test("with no start on record, or a boot that cannot be read, it is not known", () => {
  assert.equal(lastSignBeforeBoot(null, null, boot()), null);
  assert.equal(lastSignBeforeBoot("garbage", "not a date", boot()), null);
  assert.equal(lastSignBeforeBoot("1f6c-0001:4711", null, boot({ bootId: () => undefined })), null);
  assert.equal(
    lastSignBeforeBoot(null, "2026-12-09T08:00:00.000Z", boot({ bootedAt: () => undefined })),
    null,
  );
});

test("the boot time as macOS and Linux tell it", () => {
  assert.equal(
    bootFromSysctl("{ sec = 1765353600, usec = 52133 } Wed Dec 10 08:00:00 2025\n"),
    1765353600_000,
  );
  assert.equal(bootFromSysctl("nonsense"), undefined);
  assert.equal(bootFromProcStat("cpu  1 2 3\nbtime 1765353600\nprocesses 9\n"), 1765353600_000);
  assert.equal(bootFromProcStat("cpu 1 2 3\n"), undefined);
});
