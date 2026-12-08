/** Which side of a session an account can sit on; held when the profile row exists. */
export type Persona = "EXPERT" | "LEARNER";

/** The profile ids the session carries; a persona is never read from `User.role`. */
export interface PersonaSource {
  consultantProfileId?: string | null;
  learnerProfileId?: string | null;
}

/** The account's personas, always in the order expert then learner. */
export function personasOf(user: PersonaSource): Persona[] {
  const personas: Persona[] = [];
  if (user.consultantProfileId) personas.push("EXPERT");
  if (user.learnerProfileId) personas.push("LEARNER");
  return personas;
}

/** The personal dashboard home for one persona the account holds, else null. */
export function personaHomeHref(
  persona: Persona,
  user: PersonaSource,
): string | null {
  if (persona === "EXPERT") {
    return user.consultantProfileId
      ? `/dashboard/consultant/${user.consultantProfileId}/home`
      : null;
  }
  return user.learnerProfileId
    ? `/dashboard/consultee/${user.learnerProfileId}/home`
    : null;
}
