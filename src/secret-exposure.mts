// Whether text the agent's container gets holds a secret of the hosts, as it
// is or encoded: a repo may put one into a URL, a JSON value or an
// authorization header of its sandbox without anybody thinking of it as the
// same secret.

/** Shorter ones could be guessed, and would match ordinary text. */
const MIN_SECRET_LENGTH = 16;

/** The secret, or nothing when it is missing or too short to sign with. */
export const usableSecret = (secret: string | undefined): string | undefined =>
  secret !== undefined && secret.length >= MIN_SECRET_LENGTH ? secret : undefined;

/** Encodings looked through one inside the other: base64 in a URL-encoded header in JSON. */
const MAX_DEPTH = 3;

/** True when a text holds the secret, also percent-encoded, JSON-escaped or in base64 at any offset. */
export function revealsSecret(secret: string, texts: Iterable<string>): boolean {
  const needles = [secret, JSON.stringify(secret).slice(1, -1)];
  const encodedLength = Math.floor((Buffer.byteLength(secret) * 4) / 3);
  const holds = (text: string, depth: number): boolean =>
    needles.some((needle) => text.includes(needle)) ||
    (depth > 0 && decodings(text, encodedLength).some((decoded) => holds(decoded, depth - 1)));
  for (const text of texts) if (holds(text, MAX_DEPTH)) return true;
  return false;
}

/** What `text` says once decoded; runs too short to hold the secret in base64 are left out. */
function decodings(text: string, encodedLength: number): string[] {
  const out: string[] = [];
  const percent = percentDecoded(text);
  if (percent !== text) out.push(percent);
  // A form field writes a space as a plus sign.
  if (text.includes("+")) out.push(percentDecoded(text.replaceAll("+", " ")));
  // Encoders break base64 into lines.
  for (const source of new Set([text, text.replace(/\s+/g, "")])) {
    for (const [run] of source.matchAll(/[A-Za-z0-9+/_-]+/g)) {
      if (run.length < encodedLength) continue;
      // The run may begin with text that is no part of the base64.
      for (let skip = 0; skip < 4; skip++)
        out.push(Buffer.from(run.slice(skip), "base64").toString("utf8"));
    }
  }
  return out;
}

/** Every valid percent escape decoded, as bytes; anything else stays as it is. */
function percentDecoded(text: string): string {
  return text.replace(/(?:%[0-9a-fA-F]{2})+/g, (escapes) =>
    Buffer.from(escapes.replaceAll("%", ""), "hex").toString("utf8"),
  );
}
