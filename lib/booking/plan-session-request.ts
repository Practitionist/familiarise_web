/**
 * The requests the plan-session buttons send to their occurrence doors, kept
 * apart from the components so a contract test parses them with the routes' schemas.
 */
import type { SessionDropBody } from "@/schemas/appointments";

/** One release door's request: the occurrence route `door` with `body`, under a fresh idempotency key. */
export function planSessionRequest(
  appointmentId: string,
  occurrenceId: string,
  door: "return" | "drop",
  body: object,
): { url: string; init: RequestInit } {
  return {
    url: `/api/appointments/${appointmentId}/occurrences/${occurrenceId}/${door}`,
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        // Random v4, not newId(): an idempotency key.
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(body),
    },
  };
}

/** What "I can't make this session" sends: whether the confirm the expert saw named a strike. */
export function dropRequest(
  appointmentId: string,
  occurrenceId: string,
  acceptsStrike: boolean,
) {
  const body: SessionDropBody = { acceptsStrike };
  return planSessionRequest(appointmentId, occurrenceId, "drop", body);
}
