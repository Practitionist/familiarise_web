import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { forbiddenResponse, isPrivileged } from "@/lib/auth-helpers";
import {
  liveParticipant,
  NOT_COLLABORATOR_ROW,
} from "@/lib/booking/participants";
import { consultantPublicScalars } from "@/lib/data/consultant-public";
import { listDateFilterSchema } from "@/schemas/list-date-filter";
import { resolveCallerScope } from "@/lib/api/scope/caller-scope";
import type { Scope } from "@/lib/api/scope/parse";

type EventListFilters = {
  learnerProfileId: string | null;
  expertProfileId: string | null;
  startDateStr: string | null;
  endDateStr: string | null;
  /** The Appointments tab's side list: live runs that still have no sessions. */
  unscheduled: boolean;
  scope: Scope;
};

type Refusal = { ok: false; response: NextResponse };
type CallerProfiles = {
  role: string | null | undefined;
  learnerProfileId?: string | null;
  expertProfileId?: string | null;
};

/**
 * IDOR protection: a caller who is not ADMIN/STAFF may ask only for their own
 * profile's rows, and one who names no profile is given their own, so the
 * unfiltered read is never theirs.
 */
function ownProfileFilter(
  user: CallerProfiles,
  asked: {
    learnerProfileId: string | null;
    expertProfileId: string | null;
  },
  noun: string,
):
  | {
      ok: true;
      learnerProfileId: string | null;
      expertProfileId: string | null;
    }
  | Refusal {
  if (isPrivileged(user.role)) return { ok: true, ...asked };
  const { learnerProfileId, expertProfileId: consultantProfileId } = asked;
  if (learnerProfileId && user.learnerProfileId !== learnerProfileId) {
    return {
      ok: false,
      response: forbiddenResponse(
        `You can only view your own enrolled ${noun}`,
      ),
    };
  }
  if (consultantProfileId && user.expertProfileId !== consultantProfileId) {
    return {
      ok: false,
      response: forbiddenResponse(`You can only view your own ${noun}`),
    };
  }
  if (learnerProfileId || consultantProfileId) return { ok: true, ...asked };
  // User has no profile (e.g. incomplete onboarding) — must not reach the unfiltered query.
  if (!user.learnerProfileId && !user.expertProfileId) {
    return {
      ok: false,
      response: forbiddenResponse(
        `You are not authorized to view ${noun} without a profile`,
      ),
    };
  }
  return user.learnerProfileId
    ? {
        ok: true,
        learnerProfileId: user.learnerProfileId,
        expertProfileId: consultantProfileId,
      }
    : {
        ok: true,
        learnerProfileId,
        expertProfileId: user.expertProfileId ?? null,
      };
}

/** The 400 for a date range that does not parse (an unparsable date used to reach Prisma as Invalid Date and 500; the ISO schema also refuses a real-looking 2026-02-30). */
function dateRangeRefusal(
  startDateStr: string | null,
  endDateStr: string | null,
): Refusal | null {
  const dateRange = listDateFilterSchema.safeParse({
    startDateStr,
    endDateStr,
  });
  if (dateRange.success) return null;
  return {
    ok: false,
    response: NextResponse.json(
      {
        error:
          dateRange.error.issues[0]?.message ??
          "startDate and endDate must be valid ISO 8601 date-times",
        code: "INVALID_DATE",
      },
      { status: 400 },
    ),
  };
}

/**
 * Reads and authorizes the query of the webinar and class lists, including
 * their `?orgScope=`. On refusal `response` is the 400/403 the route returns
 * as is.
 *
 * `noun` is the plural in the refusal sentences; `refuseDatesOnUnscheduled`
 * is set where the unscheduled list holds runs with no sessions, which no
 * date range can match.
 */
export async function readEventListQuery(input: {
  searchParams: URLSearchParams;
  user: CallerProfiles & { id: string };
  noun: "webinars" | "classes";
  refuseDatesOnUnscheduled: boolean;
}): Promise<({ ok: true } & EventListFilters) | Refusal> {
  const { searchParams, user, noun } = input;
  const profiles = ownProfileFilter(
    user,
    {
      learnerProfileId: searchParams.get("learnerProfileId"),
      expertProfileId: searchParams.get("expertProfileId"),
    },
    noun,
  );
  if (!profiles.ok) return profiles;

  const startDateStr = searchParams.get("startDate");
  const endDateStr = searchParams.get("endDate");
  const unscheduled = searchParams.get("unscheduled") === "1";
  const badRange = dateRangeRefusal(startDateStr, endDateStr);
  if (badRange) return badRange;
  if (
    input.refuseDatesOnUnscheduled &&
    unscheduled &&
    (startDateStr || endDateStr)
  ) {
    return {
      ok: false,
      response: NextResponse.json(
        {
          error: `Unscheduled ${noun} have no dates, so they can't be filtered by a date range. Clear the dates and try again.`,
          code: "INVALID_QUERY",
        },
        { status: 400 },
      ),
    };
  }
  const scope = await resolveCallerScope({
    rawOrgScope: searchParams.get("orgScope"),
    user,
  });
  if (!scope.ok) return scope;
  return {
    ok: true,
    learnerProfileId: profiles.learnerProfileId,
    expertProfileId: profiles.expertProfileId,
    startDateStr,
    endDateStr,
    unscheduled,
    scope: scope.scope,
  };
}

/** An appointment the learner holds a live seat on. */
export function learnerLiveSeat(
  learnerProfileId: string,
): Prisma.AppointmentWhereInput {
  return {
    participants: {
      some: {
        ...liveParticipant(),
        ...NOT_COLLABORATOR_ROW,
        user: { learnerProfile: { id: learnerProfileId } },
      },
    },
  };
}

/** An appointment with a session starting in the range. */
export function occurrenceBetween(
  startDateStr: string,
  endDateStr: string,
): Prisma.AppointmentWhereInput {
  return {
    occurrences: {
      some: {
        startsAt: { gte: new Date(startDateStr), lte: new Date(endDateStr) },
      },
    },
  };
}

/** The host a learner sees on their own list: the public scalars and the host's contact. */
export const HOST_WITH_CONTACT = {
  select: {
    ...consultantPublicScalars,
    user: { select: { id: true, name: true, email: true, image: true } },
  },
} as const;
