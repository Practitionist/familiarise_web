"use server";

import { z } from "zod";
import prisma from "@/lib/prisma";
import {
  getStreamChatClient,
  withStreamCircuitBreaker,
  StreamUnavailableError,
  isExpectedStreamError,
} from "@/lib/stream-client";
import { forEachChunk } from "@/lib/stream/batch";
import { toStreamUser } from "@/lib/stream/user-payload";
import { streamLogger } from "@/lib/stream-logger";
import { markUserSynced, isUserSynced } from "@/lib/stream-cache";
import {
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
} from "@/lib/stream/dm-eligibility-statuses";
import { checkConsent, ConsentRequiredError } from "@/lib/compliance/dpdp";
import { PURPOSE_CODES } from "@/lib/compliance/purpose-codes";
import type { UpsertRefusal } from "@/lib/stream/connect-failure";
import * as Sentry from "@sentry/nextjs";
import { getSession } from "@/lib/auth-server";
import { PERSONA_PROFILE_SELECT, personaProfileIds } from "@/lib/auth/personas";
import {
  createRunFailureReporter,
  type RunFailureReporter,
} from "@/lib/observability/run-failures";

// Input validation schemas
const userIdSchema = z.string().min(1, "User ID is required");
const userIdsSchema = z
  .array(userIdSchema)
  .min(1, "At least one user ID required");
const searchTermSchema = z.string().min(1, "Search term is required").max(100);

/** How many results the caller actually sees. */
const SEARCH_RESULT_LIMIT = 20;

/**
 * How many name/email matches to pull before the relationship filter runs.
 *
 * These have to be different numbers. The relationship filter is applied in JS
 * after the query, so capping the query at the display limit meant the database
 * picked 20 rows alphabetically and the filter then discarded whichever of them
 * were strangers — a search for a common surname could return twenty unrelated
 * people, filter to zero, and never see the actual client sitting at position
 * twenty-one. The filter was silently competing with the limit for the same
 * budget.
 *
 * 200 is a deliberate ceiling rather than an unbounded fetch: `contains` on
 * `name`/`email` is a sequential scan, and this runs on every keystroke past two
 * characters. Wide enough that the filter is choosing from real candidates,
 * narrow enough that a one-letter-over-the-minimum query cannot walk the table.
 */
const SEARCH_CANDIDATE_LIMIT = 200;

const SERVER_TRUSTED = Symbol.for("familiarise.stream.serverTrusted");

type StreamActorContext = {
  trusted: boolean;
  userId: string | null;
  role: string | null;
};

const REQUESTER_USER_SELECT = {
  requestedBy: { select: { user: { select: { id: true } } } },
} as const;
const PLAN_HOST_USER_SELECT = {
  select: { expertProfile: { select: { user: { select: { id: true } } } } },
} as const;

async function requireAuthenticatedStreamActor(
  targetIds: string[],
  options?: {
    serverTrusted?: symbol;
  },
): Promise<StreamActorContext> {
  if (options?.serverTrusted === SERVER_TRUSTED) {
    return { trusted: true, userId: null, role: null };
  }
  const session = await getSession();
  if (!session?.user?.id) {
    throw new Error("Unauthorized: sign in to sync Stream user");
  }
  if (session.user.banned) {
    throw new Error("Forbidden: account suspended");
  }
  const role = session.user.role ?? null;
  const privileged = role === "ADMIN" || role === "STAFF";
  if (!privileged && !targetIds.every((id) => id === session.user.id)) {
    throw new Error("Forbidden: cannot sync another user to Stream");
  }
  return {
    trusted: privileged,
    userId: session.user.id,
    role,
  };
}

function stripStreamUserEmails<T>(payload: T, actor: StreamActorContext): T {
  if (!payload || typeof payload !== "object") {
    return payload;
  }
  const next = { ...(payload as Record<string, unknown>) };
  if ("users" in next && next.users && typeof next.users === "object") {
    next.users = Object.fromEntries(
      Object.entries(next.users as Record<string, unknown>)
        .filter(([id]) => actor.trusted || id === actor.userId)
        .map(([id, userObj]) => {
          if (!userObj || typeof userObj !== "object") return [id, userObj];
          const rest = { ...(userObj as Record<string, unknown>) };
          delete rest.email;
          return [id, rest];
        }),
    );
  }
  return next as T;
}

/** The ids Stream's refusal names as deleted or deactivated accounts. */
function accountsRefusedBy(error: unknown): Set<string> {
  if (!(error instanceof Error)) return new Set();
  const named = error.message.matchAll(
    /user \\?"?([^\s"\\]+)\\?"? was (?:deleted|deactivated)/g,
  );
  return new Set([...named].map((match) => match[1]));
}

/**
 * Upserts a user to Stream Chat
 * Uses caching to avoid redundant upserts
 * @param userId The ID of the user to upsert
 * @returns The upserted user or null if already synced
 */
export const upsertUserToStream = async (
  userId: string,
  options?: { serverTrusted?: symbol },
) => {
  // Validate input
  const validatedUserId = userIdSchema.parse(userId);
  const actor = await requireAuthenticatedStreamActor(
    [validatedUserId],
    options,
  );

  // Check cache first - skip if recently synced
  if (isUserSynced(validatedUserId)) {
    streamLogger.debug("User already synced recently, skipping", {
      userId: validatedUserId,
    });
    return null;
  }

  try {
    // Get user details from the database
    const user = await prisma.user.findUnique({
      where: { id: validatedUserId },
      select: {
        id: true,
        name: true,
        image: true,
        role: true,
      },
    });

    if (!user) {
      throw new Error(`User not found: ${validatedUserId}`);
    }

    // DPDP Act 2023: refuse to hand user PII over to Stream.io when the
    // user has withdrawn (or never granted) consent for STREAM_DATA_PROCESSING.
    // The signup hook auto-stamps this; a full opt-out via the org consent
    // flow (DELETE /api/organizations/[orgId]/consent with no purposeCode)
    // revokes it and `checkConsent` returns false, killing future video/chat
    // sessions. There is no personal self-service re-grant page today; consent
    // is re-established by an org admin via that consent route (#701).
    const hasStreamConsent = await checkConsent({
      userId: user.id,
      purposeCode: PURPOSE_CODES.STREAM_DATA_PROCESSING,
    });
    if (!hasStreamConsent) {
      streamLogger.warn(
        "Refusing Stream upsert — STREAM_DATA_PROCESSING consent absent",
        {
          userId: user.id,
        },
      );
      throw new ConsentRequiredError(
        PURPOSE_CODES.STREAM_DATA_PROCESSING,
        "Video and chat are unavailable because data-processing consent for messaging has not been granted (or was withdrawn). Consent is established at signup and managed by your organization administrator.",
      );
    }

    const client = getStreamChatClient();
    const streamUser = toStreamUser(user);

    streamLogger.debug("Upserting user to Stream", {
      userId: user.id,
      role: streamUser.role,
    });

    // Upsert the user to Stream Chat
    // #473 — fast-fail under a Stream outage instead of blocking the dashboard
    // on the 30s timeout. Breaker-open rethrows StreamUnavailableError, which
    // the caller's existing catch logs and surfaces gracefully.
    const upserted = await withStreamCircuitBreaker(
      () => client.upsertUser(streamUser),
      () => {
        throw new StreamUnavailableError();
      },
    );

    // Mark as synced in cache
    markUserSynced(user.id);

    return stripStreamUserEmails(upserted, actor);
  } catch (error) {
    // A consent gate is a deliberate refusal (already warn-logged above), not
    // an infra failure — rethrow without an error-level log so it doesn't
    // pollute error-monitoring dashboards with false positives.
    if (error instanceof ConsentRequiredError) {
      throw error;
    }
    // Code 16 / 404 on an upsert is the account itself — deactivated by a
    // moderation ban, or missing — not an outage. Returned, not thrown: Sentry
    // auto-captures anything a server action throws, and this made three error
    // shapes per page load for one disabled account. The client classifies
    // the connect that follows and reports it once.
    if (isExpectedStreamError(error)) {
      streamLogger.warn(
        "Stream refused the upsert — account deactivated or missing",
        {
          userId: validatedUserId,
        },
      );
      const refusal: UpsertRefusal = { refused: "account-disabled" };
      return refusal;
    }
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    streamLogger.error("Failed to upsert user to Stream", error, {
      userId: validatedUserId,
    });
    throw error;
  }
};

/**
 * Upserts multiple users to Stream Chat in a single batch call
 * Much more efficient than individual upserts
 * @param userIds The IDs of the users to upsert
 * @returns The upserted users
 */
export const upsertUsersToStream = async (
  userIds: string[],
  options?: { serverTrusted?: symbol; failures?: RunFailureReporter },
) => {
  // Validate input
  const validatedIds = userIdsSchema.parse(userIds);
  const actor = await requireAuthenticatedStreamActor(validatedIds, options);
  // A sweep passes its run reporter so a failure is reported once per run, not per call.
  const failures =
    options?.serverTrusted === SERVER_TRUSTED ? options.failures : undefined;

  // Filter out already synced users
  const unsyncedIds = validatedIds.filter((id) => !isUserSynced(id));

  // #1580 — callers building a channel roster need to know who was NOT synced
  // (no STREAM_DATA_PROCESSING consent, or unknown), or Stream refuses the roster.
  if (unsyncedIds.length === 0) {
    streamLogger.debug("All users already synced, skipping batch upsert", {
      totalRequested: validatedIds.length,
    });
    return { users: {}, droppedIds: [] as string[] };
  }

  try {
    // Get user details from the database
    const users = await prisma.user.findMany({
      where: { id: { in: unsyncedIds } },
      select: {
        id: true,
        name: true,
        image: true,
        role: true,
      },
    });

    if (users.length === 0) {
      streamLogger.warn("No users found for batch upsert", {
        requestedIds: unsyncedIds,
      });
      return stripStreamUserEmails(
        { users: {}, droppedIds: unsyncedIds },
        actor,
      );
    }

    // DPDP gate (batch). Filter out users who have withdrawn — or never
    // granted — STREAM_DATA_PROCESSING consent. The non-consenters are
    // logged for ops visibility; the channel proceeds with the
    // consenters only. The signup auth hook stamps consent at account
    // creation so this should only filter when a user explicitly
    // withdraws via the in-app /consent route.
    const consentResults = await Promise.all(
      users.map(async (u) => ({
        user: u,
        hasConsent: await checkConsent({
          userId: u.id,
          purposeCode: PURPOSE_CODES.STREAM_DATA_PROCESSING,
        }),
      })),
    );
    const consenters = consentResults
      .filter((r) => r.hasConsent)
      .map((r) => r.user);
    const droppedIds = consentResults
      .filter((r) => !r.hasConsent)
      .map((r) => r.user.id);
    if (droppedIds.length > 0) {
      streamLogger.warn(
        "Batch upsert dropping users missing STREAM_DATA_PROCESSING consent",
        { droppedIds, droppedCount: droppedIds.length },
      );
    }
    const unknownIds = unsyncedIds.filter(
      (id) => !users.some((u) => u.id === id),
    );
    if (consenters.length === 0) {
      return stripStreamUserEmails(
        { users: {}, droppedIds: [...droppedIds, ...unknownIds] },
        actor,
      );
    }

    const client = getStreamChatClient();

    const streamUsers = consenters.map(toStreamUser);

    streamLogger.debug("Batch upserting users to Stream", {
      count: streamUsers.length,
      skipped: validatedIds.length - unsyncedIds.length,
      droppedNoConsent: droppedIds.length,
    });

    // #1134 P1-20 — chunked at Stream's documented 100-users-per-request
    // ceiling. This used to hand the whole array to one call, so a webinar
    // roster above 100 (the plan default, and Webinar.maxParticipants is
    // unbounded) produced an oversized request that threw — and the attendee
    // silently got no chat.
    // #473 — fast-fail each batch under a Stream outage.
    let result: Awaited<ReturnType<typeof client.upsertUsers>> | undefined;
    // Stream refuses a whole batch for one deleted or deactivated account, so
    // the accounts it names are left out and the rest are sent again.
    const refused = new Map<string, unknown>();
    await forEachChunk(streamUsers, async (batch) => {
      let pending = batch;
      while (pending.length > 0) {
        try {
          result = await withStreamCircuitBreaker(
            () => client.upsertUsers(pending),
            () => {
              throw new StreamUnavailableError();
            },
            failures,
          );
          return;
        } catch (error) {
          const named = accountsRefusedBy(error);
          const kept = pending.filter((u) => !named.has(u.id));
          if (kept.length === pending.length) throw error;
          for (const u of pending) {
            if (named.has(u.id)) refused.set(u.id, error);
          }
          pending = kept;
        }
      }
    });

    if (refused.size > 0) {
      const reporter = failures ?? createRunFailureReporter("stream");
      for (const [userId, error] of refused) {
        reporter.add(
          "stream-upsert-account-refused",
          error,
          { userId },
          { level: "warning" },
        );
      }
      // A run's own reporter is flushed by its owner.
      if (!failures) reporter.flush();
    }

    const synced = consenters.filter((user) => !refused.has(user.id));
    synced.forEach((user) => markUserSynced(user.id));

    return stripStreamUserEmails(
      {
        ...result,
        droppedIds: [...droppedIds, ...unknownIds, ...refused.keys()],
      },
      actor,
    );
  } catch (error) {
    if (!failures) {
      Sentry.captureException(
        error instanceof Error ? error : new Error(String(error)),
        { tags: { subsystem: "stream" } },
      );
    }
    streamLogger.error("Failed to batch upsert users to Stream", error, {
      userCount: unsyncedIds.length,
    });
    throw error;
  }
};

/**
 * Enhanced user search with relationship status for Direct Message dialog.
 * Uses batched queries instead of per-user relationship checks to minimize DB round-trips.
 * @param searchTerm The term to search for (name or email)
 * @param currentUserId The current user's ID to exclude from results
 * @returns Users with relationship status information
 */
export const searchUsersWithRelationships = async (searchTerm: string) => {
  // Validate inputs
  const validatedTerm = searchTermSchema.parse(searchTerm.trim());

  // Identity comes from the SESSION, not from a parameter. This module is
  // `"use server"`, so every export is remotely invocable; the previous
  // signature took `currentUserId` from the caller, which let anyone enumerate
  // another user's related parties (names, emails, avatars) by passing their
  // id.
  const session = await getSession();
  if (!session?.user?.id) {
    throw new Error("Unauthorized: sign in to search users");
  }
  const validatedUserId = userIdSchema.parse(session.user.id);

  try {
    // Fetch current user's profile IDs once
    const [currentUser, users] = await Promise.all([
      prisma.user
        .findUnique({
          where: { id: validatedUserId },
          select: PERSONA_PROFILE_SELECT,
          relationLoadStrategy: "join",
        })
        .then((row) => row && personaProfileIds(row)),
      prisma.user
        .findMany({
          where: {
            AND: [
              // Stream's system and recording users live only in Stream, never in this table.
              { id: { not: validatedUserId } },
              {
                OR: [
                  { name: { contains: validatedTerm, mode: "insensitive" } },
                  { email: { contains: validatedTerm, mode: "insensitive" } },
                ],
              },
            ],
          },
          select: {
            id: true,
            name: true,
            email: true,
            image: true,
            role: true,
            ...PERSONA_PROFILE_SELECT,
          },
          take: SEARCH_CANDIDATE_LIMIT,
          orderBy: [{ name: "asc" }],
          relationLoadStrategy: "join",
        })
        .then((rows) =>
          rows.map((row) => ({ ...row, ...personaProfileIds(row) })),
        ),
    ]);

    // No caller profile means no relationship is derivable, so nothing is
    // returnable. This branch used to `return users.map(… hasRelationship:
    // false)` — handing back the full unfiltered match set precisely when the
    // relationship check could not run, which is the one case where it mattered
    // most. Fail closed.
    if (!currentUser || users.length === 0) {
      return [];
    }

    // Batch: find all related user IDs in a few queries instead of N+1
    const resultConsultantProfileIds = users
      .map((u) => u.expertProfileId)
      .filter((id): id is string => !!id);
    const resultLearnerProfileIds = users
      .map((u) => u.learnerProfileId)
      .filter((id): id is string => !!id);

    const relatedUserIds = new Set<string>();
    const addRequesterIds = (
      rows: { requestedBy?: { user?: { id: string } | null } | null }[],
    ) =>
      rows.forEach((r) => {
        if (r.requestedBy?.user?.id) relatedUserIds.add(r.requestedBy.user.id);
      });
    const addHostIds = (
      plans: ({
        expertProfile?: { user?: { id: string } | null } | null;
      } | null)[],
    ) =>
      plans.forEach((plan) => {
        if (plan?.expertProfile?.user?.id)
          relatedUserIds.add(plan.expertProfile.user.id);
      });

    // Build parallel batched relationship queries
    const relationshipQueries: Promise<void>[] = [];

    // Current user is consultant → find consultees among results
    if (currentUser.expertProfileId && resultLearnerProfileIds.length > 0) {
      relationshipQueries.push(
        prisma.consultation
          .findMany({
            where: {
              consultationPlan: {
                expertProfileId: currentUser.expertProfileId,
              },
              requestedById: { in: resultLearnerProfileIds },
              status: dmEligibleStatusFilter(),
              ...excludeNonDmDirectBooking(),
            },
            select: REQUESTER_USER_SELECT,
          })
          .then(addRequesterIds),
        // No `schedulingPeriodEndsAt` bound: under the ever-transacted rule a
        // lapsed subscription is still a relationship that happened, and the
        // window used to make this disagree with the search routes about who
        // counts as connected. Same set everywhere now — see
        // lib/stream/dm-eligibility.ts.
        prisma.mentorship
          .findMany({
            where: {
              mentorshipPlan: {
                expertProfileId: currentUser.expertProfileId,
              },
              requestedById: { in: resultLearnerProfileIds },
              status: dmEligibleStatusFilter(),
              ...excludeNonDmDirectBooking(),
            },
            select: REQUESTER_USER_SELECT,
          })
          .then(addRequesterIds),
      );
    }

    // Current user is consultee → find consultants among results
    if (currentUser.learnerProfileId && resultConsultantProfileIds.length > 0) {
      relationshipQueries.push(
        prisma.consultation
          .findMany({
            where: {
              consultationPlan: {
                expertProfileId: { in: resultConsultantProfileIds },
              },
              requestedById: currentUser.learnerProfileId,
              status: dmEligibleStatusFilter(),
              ...excludeNonDmDirectBooking(),
            },
            select: { consultationPlan: PLAN_HOST_USER_SELECT },
          })
          .then((rows) => addHostIds(rows.map((r) => r.consultationPlan))),
        prisma.mentorship
          .findMany({
            where: {
              mentorshipPlan: {
                expertProfileId: { in: resultConsultantProfileIds },
              },
              requestedById: currentUser.learnerProfileId,
              status: dmEligibleStatusFilter(),
              ...excludeNonDmDirectBooking(),
            },
            select: { mentorshipPlan: PLAN_HOST_USER_SELECT },
          })
          .then((rows) => addHostIds(rows.map((r) => r.mentorshipPlan))),
      );
    }

    // NOTE: no shared-slot arm here, matching `canDirectMessage` (PR #1188
    // review). Co-membership of an event slot used to mark fellow attendees as
    // "related", which put consultee↔consultee rows into search that the open
    // route's eligibility gate then refused — a row you can see but cannot
    // click, and one step toward re-opening peer DMs. Event chat goes through
    // the team channel via the open route's event arm.

    await Promise.all(relationshipQueries);

    // Drop unrelated users rather than ranking them below related ones.
    //
    // `hasRelationship` was a SORT KEY, not a filter: a search for "char"
    // returned every Charlotte on the platform — name, email, avatar and role —
    // with the connected ones merely listed first. That is a directory of the
    // entire user base behind a two-character query, and the field name made it
    // read like a gate. Unrelated users are now not returned at all.
    //
    // `hasRelationship` stays on the payload, and is now always `true`. It is
    // kept so existing consumers do not break on a missing key; new code should
    // treat presence in this list as the answer.
    const usersWithRelationships = users
      .filter((user) => relatedUserIds.has(user.id))
      .map((user) => ({
        id: user.id,
        name: user.name,
        email: user.email,
        image: user.image,
        role: user.role,
        hasRelationship: true as const,
      }));

    // Code-unit ordering, not localeCompare — same rule as the channel ids
    // (#1134 P0-3). Nothing keys off this ordering, but the codebase has been
    // bitten once by ICU-dependent sorts and a consistent habit is cheaper than
    // remembering which sorts are load-bearing.
    usersWithRelationships.sort((a, b) => {
      const an = a.name || "";
      const bn = b.name || "";
      return an < bn ? -1 : an > bn ? 1 : 0;
    });

    // Truncated here, AFTER filtering and sorting — never in the query.
    const page = usersWithRelationships.slice(0, SEARCH_RESULT_LIMIT);

    streamLogger.debug("User search completed", {
      term: validatedTerm,
      candidateCount: users.length,
      relatedCount: usersWithRelationships.length,
      resultCount: page.length,
      candidateLimitHit: users.length === SEARCH_CANDIDATE_LIMIT,
    });

    return page;
  } catch (error) {
    Sentry.captureException(
      error instanceof Error ? error : new Error(String(error)),
      { tags: { subsystem: "stream" } },
    );
    streamLogger.error("User search failed", error, {
      searchTerm: validatedTerm,
    });
    throw error;
  }
};

/**
 * The ungated `checkUserRelationship` and deprecated `searchUsers` exports were
 * REMOVED from this `"use server"` module (PR #1188 review): every export here
 * is remotely invocable, so they answered "do these two arbitrary users share a
 * booking?" and global PII search to any browser. The rule's one implementation
 * is `canDirectMessage` in `lib/stream/dm-eligibility.ts`; user-facing search
 * goes through the session-scoped `searchUsersWithRelationships` or the
 * `/api/stream/search-consultees` route.
 */
