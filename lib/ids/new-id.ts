/**
 * Every application-minted row id: an RFC 9562 UUIDv7 (48-bit Unix-ms timestamp, version 7,
 * variant 10, then a random-seeded counter per section 6.2 Method 1, then random bits).
 * Ids from one process sort in the order they were minted, even within one millisecond or
 * when the clock steps back. A v7 id shows when it was made, so secrets, tokens, nonces and
 * idempotency keys stay `crypto.randomUUID()` (`scripts/ci/check-uuid-v4-mints.ts`).
 */

const HEX = Array.from({ length: 256 }, (_, i) =>
  i.toString(16).padStart(2, "0"),
);
const COUNTER_MAX = 0xffffffff;

let lastMs = -1;
let counter = 0;

/** 31 random bits, so a fresh millisecond can take at least 2^31 more ids before it rolls over. */
function counterSeed(random: Uint8Array): number {
  return (
    (random[6] << 23) | (random[7] << 15) | (random[8] << 7) | (random[9] >>> 1)
  );
}

export function newId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);

  const now = Date.now();
  if (now > lastMs) {
    lastMs = now;
    counter = counterSeed(bytes);
  } else if (counter < COUNTER_MAX) {
    counter += 1;
  } else {
    lastMs += 1;
    counter = counterSeed(bytes);
  }

  const ms = lastMs;
  bytes[0] = Math.floor(ms / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(ms / 2 ** 32) & 0xff;
  bytes[2] = (ms >>> 24) & 0xff;
  bytes[3] = (ms >>> 16) & 0xff;
  bytes[4] = (ms >>> 8) & 0xff;
  bytes[5] = ms & 0xff;
  bytes[6] = 0x70 | ((counter >>> 28) & 0x0f);
  bytes[7] = (counter >>> 20) & 0xff;
  bytes[8] = 0x80 | ((counter >>> 14) & 0x3f);
  bytes[9] = (counter >>> 6) & 0xff;
  bytes[10] = ((counter << 2) & 0xfc) | (bytes[10] & 0x03);

  const h = Array.from(bytes, (b) => HEX[b]);
  return (
    h.slice(0, 4).join("") +
    "-" +
    h.slice(4, 6).join("") +
    "-" +
    h.slice(6, 8).join("") +
    "-" +
    h.slice(8, 10).join("") +
    "-" +
    h.slice(10).join("")
  );
}

/** The smallest v7 id minted at `ms`: every id minted at `ms` or later sorts at or after it. */
export function firstIdAt(ms: number): string {
  const hex = Math.floor(ms).toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
}
