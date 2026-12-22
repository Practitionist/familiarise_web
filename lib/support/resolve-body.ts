/** The PATCH body a staff resolve sends: the move and the note the customer reads. */
export function resolveCaseBody(
  note: string,
  expectedUpdatedAt: string | undefined,
) {
  return {
    status: "RESOLVED" as const,
    closingMessage: note.trim(),
    expectedUpdatedAt,
  };
}
