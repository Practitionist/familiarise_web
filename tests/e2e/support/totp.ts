/** The six digits an authenticator app shows for this secret now (RFC 6238, SHA-1, 30 s). */
import { createHmac } from "node:crypto";

export function totpCode(secret: string, now: number = Date.now()): string {
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(now / 30_000)));
  const hash = createHmac("sha1", secret).update(step).digest();
  const offset = hash[hash.length - 1] & 0x0f;
  const value = hash.readUInt32BE(offset) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, "0");
}
