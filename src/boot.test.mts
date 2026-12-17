import assert from "node:assert/strict";
import { test } from "node:test";
import { type Boot, bootFromProcStat, bootFromSysctl, startedBeforeBoot } from "./boot.mts";

const BOOTED = Date.parse("2026-12-10T08:00:00.000Z");
const boot = (over: Partial<Boot> = {}): Boot => ({
  bootedAt: () => BOOTED,
  bootId: () => "1f6c-0002",
  ...over,
});

test("a supervisor started before the machine's last boot: the machine restarted under it", () => {
  // Linux: the start time names the boot it was taken in.
  assert.equal(startedBeforeBoot("1f6c-0001:4711", null, boot()), true);
  assert.equal(startedBeforeBoot("1f6c-0002:4711", null, boot()), false);
  // Elsewhere: what ps printed, in local time.
  const before = new Date(BOOTED - 3_600_000).toString().slice(0, 24);
  const after = new Date(BOOTED + 3_600_000).toString().slice(0, 24);
  assert.equal(startedBeforeBoot(before, null, boot()), true);
  assert.equal(startedBeforeBoot(after, null, boot()), false);
  // Only a launch time on record.
  assert.equal(startedBeforeBoot(null, "2026-12-09T08:00:00.000Z", boot()), true);
  assert.equal(startedBeforeBoot(null, "2026-12-11T08:00:00.000Z", boot()), false);
});

test("with no start on record, or a boot that cannot be read, it is not known", () => {
  assert.equal(startedBeforeBoot(null, null, boot()), null);
  assert.equal(startedBeforeBoot("garbage", null, boot()), null);
  assert.equal(startedBeforeBoot("1f6c-0001:4711", null, boot({ bootId: () => undefined })), null);
  assert.equal(
    startedBeforeBoot(null, "2026-12-09T08:00:00.000Z", boot({ bootedAt: () => undefined })),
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
