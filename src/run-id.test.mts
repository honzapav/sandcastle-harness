import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RUN_ID, parseRunId, RUN_ID_ENV, RunIdError, takeRunId } from "./run-id.mts";

test("a start without a run id is r0", () => {
  assert.equal(DEFAULT_RUN_ID, "r0");
  assert.equal(parseRunId(undefined), "r0");
  assert.equal(parseRunId(""), "r0");
  assert.deepEqual(takeRunId(["start", "work"]), { runId: "r0", args: ["start", "work"] });
});

test("a run id is r<number> without leading zeros", () => {
  assert.equal(parseRunId("r1"), "r1");
  assert.equal(parseRunId("r4821"), "r4821");
  for (const bad of ["1", "r", "r01", "R1", "r-1", "r1 ", "r1;ls", "../r1", "r1/x"])
    assert.throws(() => parseRunId(bad), RunIdError, bad);
});

test("--run-id is taken out of the arguments in both spellings", () => {
  assert.deepEqual(takeRunId(["start", "--run-id", "r7", "work"]), {
    runId: "r7",
    args: ["start", "work"],
  });
  assert.deepEqual(takeRunId(["--run-id=r12", "stop"]), { runId: "r12", args: ["stop"] });
  assert.throws(() => takeRunId(["start", "--run-id"]), RunIdError);
  assert.throws(() => takeRunId(["start", "--run-id", "seven"]), RunIdError);
});

test("the supervisor reads its run id from the environment", () => {
  assert.equal(RUN_ID_ENV, "SANDCASTLE_RUN_ID");
  assert.equal(parseRunId({ [RUN_ID_ENV]: "r3" }[RUN_ID_ENV]), "r3");
});
