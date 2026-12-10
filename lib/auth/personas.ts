import type { Persona } from "@prisma/client";

/** Which side of a session an account can sit on; held when the profile row exists. */
export type { Persona };

/** The profile ids the session carries; a persona is never read from `User.role`. */
export interface PersonaSource {
  expertProfileId?: string | null;
  learnerProfileId?: string | null;
}

/** The account's personas, always in the order expert then learner. */
export function personasOf(user: PersonaSource): Persona[] {
  const personas: Persona[] = [];
  if (user.expertProfileId) personas.push("EXPERT");
  if (user.learnerProfileId) personas.push("LEARNER");
  return personas;
}

/** The personal dashboard home for one persona the account holds, else null. */
export function personaHomeHref(
  persona: Persona,
  user: PersonaSource,
): string | null {
  if (persona === "EXPERT") {
    return user.expertProfileId
      ? `/dashboard/consultant/${user.expertProfileId}/home`
      : null;
  }
  return user.learnerProfileId
    ? `/dashboard/consultee/${user.learnerProfileId}/home`
    : null;
}

/** The relation select that reads an account's two persona profile ids. */
export const PERSONA_PROFILE_SELECT = {
  expertProfile: { select: { id: true } },
  learnerProfile: { select: { id: true } },
} as const;

/** The profile ids from a user row read with `PERSONA_PROFILE_SELECT`. */
export function personaProfileIds(row: {
  expertProfile?: { id: string } | null;
  learnerProfile?: { id: string } | null;
}): { expertProfileId: string | null; learnerProfileId: string | null } {
  return {
    expertProfileId: row.expertProfile?.id ?? null,
    learnerProfileId: row.learnerProfile?.id ?? null,
  };
}
