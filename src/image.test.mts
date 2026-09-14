import assert from "node:assert/strict";
import { test } from "node:test";
import { imageBuildReason, parseImageCreated } from "./image.mts";

const t = (iso: string) => new Date(iso);

test("a missing image is built", () => {
  assert.equal(imageBuildReason({ imageCreated: null, dockerfileModified: t("2026-09-01T10:00:00Z") }), "missing");
});

test("a Dockerfile newer than the image triggers a rebuild", () => {
  assert.equal(
    imageBuildReason({ imageCreated: t("2026-09-01T10:00:00Z"), dockerfileModified: t("2026-09-02T08:00:00Z") }),
    "dockerfile-newer",
  );
});

test("an image newer than the Dockerfile is kept", () => {
  assert.equal(imageBuildReason({ imageCreated: t("2026-09-02T10:00:00Z"), dockerfileModified: t("2026-09-01T08:00:00Z") }), null);
  assert.equal(imageBuildReason({ imageCreated: t("2026-09-02T10:00:00Z"), dockerfileModified: t("2026-09-02T10:00:00Z") }), null);
});

test("parses docker's creation timestamp with nanoseconds", () => {
  assert.equal(parseImageCreated("2026-09-03T18:39:12.123456789Z\n")?.toISOString(), "2026-09-03T18:39:12.123Z");
  assert.equal(parseImageCreated("2026-09-03T18:39:12Z")?.toISOString(), "2026-09-03T18:39:12.000Z");
  assert.equal(parseImageCreated(""), null);
  assert.equal(parseImageCreated("Error: No such image"), null);
});
