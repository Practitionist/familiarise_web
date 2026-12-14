import type { PlatformRole } from "@prisma/client";

import { PERSONA_LABEL, userRoleLabel } from "@/lib/labels/personal-dashboard";
import { personasOf, type PersonaSource } from "@/lib/auth/personas";
import { formatOperatorInstant } from "@/lib/time/operator-zone";
import type { Tone } from "@/lib/ui/tone";

/**
 * An account's state as the console names it, in the order one wins over the
 * next: erased, banned, suspended, erasure pending, active. The Users list and
 * User 360 read it here; `accountStateWhere` is the same rule as a list filter.
 * Free of database imports, so screens import it.
 */
export const ACCOUNT_STATES = [
  "ACTIVE",
  "SUSPENDED",
  "BANNED",
  "ERASURE_PENDING",
  "ERASED",
] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

type Instant = Date | string;

/** The stored fields the state is derived from. */
export interface AccountStatusFacts {
  banned: boolean | null;
  banExpires: Instant | null;
  erasedAt: Instant | null;
  /** An erasure request is still open for the account. */
  erasurePending: boolean;
}

export interface AccountStatus {
  state: AccountState;
  /** When a suspension ends; null for every other state. */
  until: string | null;
}

/** A ban with an end is a suspension; one whose end has passed no longer binds. */
export function accountStatusOf(
  facts: AccountStatusFacts,
  now: Date = new Date(),
): AccountStatus {
  if (facts.erasedAt) return { state: "ERASED", until: null };
  if (facts.banned) {
    if (!facts.banExpires) return { state: "BANNED", until: null };
    const until = new Date(facts.banExpires);
    if (until.getTime() > now.getTime()) {
      return { state: "SUSPENDED", until: until.toISOString() };
    }
  }
  if (facts.erasurePending) return { state: "ERASURE_PENDING", until: null };
  return { state: "ACTIVE", until: null };
}

const STATE_BADGE: Record<AccountState, { label: string; tone: Tone }> = {
  ACTIVE: { label: "Active", tone: "success" },
  SUSPENDED: { label: "Suspended", tone: "critical" },
  BANNED: { label: "Banned", tone: "critical" },
  ERASURE_PENDING: { label: "Erasure pending", tone: "caution" },
  ERASED: { label: "Erased", tone: "neutral" },
};

/** A state's word, for a filter option. */
export const accountStateLabel = (state: AccountState): string =>
  STATE_BADGE[state].label;

/** The badge for a status; a suspension names the India day it ends. */
export function accountStatusBadge(status: AccountStatus): {
  label: string;
  tone: Tone;
} {
  const badge = STATE_BADGE[status.state];
  if (status.state !== "SUSPENDED" || !status.until) return badge;
  return {
    ...badge,
    label: `Suspended until ${formatOperatorInstant(status.until, "date")}`,
  };
}

/** The stored roles named beside the personas: every role but the plain user. */
const STORED_ROLE_WORDS: ReadonlySet<string> = new Set([
  "STAFF",
  "ADMIN",
  "ORG_OPERATOR",
] satisfies PlatformRole[]);

/**
 * An account's roles in words: each persona it holds, then an operator or
 * workspace role. An account with neither reads as its stored role.
 */
export function accountRoleWords(
  account: PersonaSource & { role: string | null | undefined },
): string[] {
  const words = personasOf(account).map((persona) => PERSONA_LABEL[persona]);
  if (account.role && STORED_ROLE_WORDS.has(account.role)) {
    words.push(userRoleLabel(account.role));
  }
  return words.length > 0 ? words : [userRoleLabel(account.role)];
}
