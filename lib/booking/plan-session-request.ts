/**
 * The requests the plan-session buttons send to their occurrence doors and the
 * rows they offer, kept apart from the components so a contract test parses
 * them with the routes' schemas.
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

export interface PlanSessionRow {
  id: string;
  startsAt: Date | string;
  completionStatus: string | null;
  isTentative?: boolean | null;
  deletedAt?: Date | string | null;
}

const toDate = (v: Date | string) => (v instanceof Date ? v : new Date(v));

/** The plan's placed, confirmed sessions still ahead, by id: the ones a release door offers. */
export function upcomingPlanSessions<T extends PlanSessionRow>(
  sessions: readonly T[],
  now: Date,
): Map<string, T> {
  return new Map(
    sessions
      .filter(
        (s) =>
          !s.deletedAt &&
          !s.isTentative &&
          (s.completionStatus ?? "SCHEDULED") === "SCHEDULED" &&
          toDate(s.startsAt).getTime() > now.getTime(),
      )
      .map((s) => [s.id, s]),
  );
}

/** A door's refusal, with the code the server answered so a control can act on it. */
export class PlanSessionRequestError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
  ) {
    super(message);
    this.name = "PlanSessionRequestError";
  }
}

export async function postPlanSession(request: {
  url: string;
  init: RequestInit;
}) {
  const res = await fetch(request.url, request.init);
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    code?: string;
    planEndsAt?: string;
    renewal?: { kind: "moved" | "extended" } | null;
  };
  if (!res.ok) {
    throw new PlanSessionRequestError(
      data.error ?? "Something went wrong",
      data.code ?? null,
    );
  }
  return data;
}
