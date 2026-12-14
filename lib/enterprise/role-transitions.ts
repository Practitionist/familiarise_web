/**
 * Per-org persona transition policy.
 *
 * A member cannot switch between EXPERT and LEARNER within one membership:
 * they are removed and re-invited with the new persona, which writes a fresh
 * row with the matching profile link and a clean audit entry. The other rules
 * (history, OWNER-only rungs, the last OWNER) live in
 * `lib/enterprise/membership-guards.ts`, which calls this.
 */

import type { Persona } from "@prisma/client";

export function isBlockedPersonaTransition(
  from: Persona | null,
  to: Persona | null,
): boolean {
  return from !== null && to !== null && from !== to;
}
