import assert from "node:assert/strict";
import { test } from "node:test";
import { revealsSecret, usableSecret } from "./secret-exposure.mts";

const SECRET = 'a-host/secret+of the "webhook"';
const base64 = (text: string): string => Buffer.from(text).toString("base64");

const everyByte = (text: string): string =>
  [...Buffer.from(text)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");

for (const [name, value] of [
  ["itself", SECRET],
  ["inside a longer value", `https://x.test/?key=${SECRET}&a=1`],
  ["in JSON", JSON.stringify({ hook: { secret: SECRET } })],
  ["URL-encoded", `https://x.test/?key=${encodeURIComponent(SECRET)}`],
  ["as a form field", new URLSearchParams({ key: SECRET }).toString()],
  ["every byte percent-encoded, lower case", everyByte(SECRET)],
  ["base64", base64(SECRET)],
  ["base64 without padding", base64(SECRET).replace(/=+$/, "")],
  ["base64url", Buffer.from(`~~~${SECRET}???`).toString("base64url")],
  ["base64 behind one byte", `Basic ${base64(`u${SECRET}`)}`],
  ["base64 behind two bytes", `Authorization=Basic ${base64(`u:${SECRET}@x`)}`],
  ["base64 glued to other text", `ab${base64(SECRET)}`],
  ["base64 in lines", base64(`${"x".repeat(70)}${SECRET}`).replace(/(.{20})/g, "$1\n")],
  ["base64, URL-encoded", `Authorization=Basic%20${encodeURIComponent(base64(`u:${SECRET}`))}`],
  ["base64 of its URL-encoded form", base64(`key=${encodeURIComponent(SECRET)}`)],
  ["base64 of JSON", base64(JSON.stringify({ secret: SECRET }))],
] as [string, string][]) {
  test(`a value with the secret ${name} reveals it`, () => {
    assert.equal(revealsSecret(SECRET, ["clean", value]), true);
  });
}

test("values without the secret do not reveal it", () => {
  const clean = [
    "",
    "100% of 5%zz",
    SECRET.slice(0, -1),
    base64(SECRET.slice(1)),
    "https://x.test/?a=%20b",
    "A".repeat(50_000),
  ];
  assert.equal(revealsSecret(SECRET, clean), false);
});

test("an empty or short secret is no secret", () => {
  assert.equal(usableSecret(undefined), undefined);
  assert.equal(usableSecret(""), undefined);
  assert.equal(usableSecret("fifteen-chars-x"), undefined);
  assert.equal(usableSecret("sixteen-chars-xy"), "sixteen-chars-xy");
});
