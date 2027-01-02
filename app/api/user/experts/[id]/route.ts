import {
  dropUnchangedPastWindows,
  hasCustomWindowEnded,
} from "@/lib/scheduling/past-windows";
import { lockExpertPayoutDefault } from "@/lib/payments/payouts/payout-account-change";
import prisma, { type Tx } from "@/lib/prisma";
import { withSerializableRetry } from "@/lib/db/serializable-retry";
import {
  mergeAdjacentCustomRows,
  mergeAdjacentWeeklyRows,
} from "@/utils/scheduling-engine/mergeAdjacentWeeklyRows";
import {
  expertPublicScalars,
  expertPublicApiSchema,
  publicProfileUserSelect,
} from "@/lib/data/expert-public";
import {
  BookingMode,
  DayOfWeek,
  type OrgPlanVisibility,
  Prisma,
  ScheduleType,
} from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  AVAILABILITY_CHANGED,
  parseExpertSettingsSave,
} from "@/schemas/expert-settings";
import {
  availabilityDigest,
  readAvailabilityDigest,
  type AvailabilityDigestInput,
} from "@/lib/scheduling/availability-digest";
import { maxActivePlanClientsSchema } from "@/schemas/plan-clients";
import { checkActiveAppointments } from "@/lib/booking/active-appointments";
import { hostedBookingsForUser } from "@/lib/booking/hosted-bookings";
import { getSession } from "@/lib/auth-server";
import {
  purgeExpertSurfaces,
  purgeReviewSurfaces,
} from "@/lib/data/public-cache";
import { publicExpertReviewsWhere } from "@/lib/reviews-plan";
import {
  afterCollaborationEnded,
  endCollaborationsForUser,
} from "@/lib/collaborators/ending";
import { apiError } from "@/lib/errors";
import { isForeignKeyViolation } from "@/lib/db/pg-errors";
import { oneOnOnePlanDiscoverableWhere } from "@/lib/api/plans/visibility";
import { dateToMinuteUtc } from "@/utils/scheduling-engine/slotTimeUtils";
import {
  AVAILABILITY_REFUSAL_STATUS,
  validateCustomWindows,
  validateWeeklyWindows,
  weeklyZoneRefusal,
} from "@/lib/scheduling/availability-contract";
import {
  NONE_UNCOVERED,
  previewNewlyUncovered,
  settleAvailabilityWrite,
  type UncoveredUpcoming,
} from "@/lib/scheduling/uncovered-upcoming";
import type { ActiveAppointmentsResult } from "@/lib/booking/active-appointments";
import {
  resolveWeeklyTimezone,
  resolveWeeklyUtcOffsetMinutes,
  WeeklyOffsetConflictError,
  weeklyLocalColumnsForSave,
} from "@/lib/scheduling/weeklyUtcOffset";
import { partitionWeeklyRows } from "@/utils/schedule/weekly-projection";
import { malformedIdResponse, readJsonBody } from "@/lib/api/parse";
import {
  isMembershipRestrictError,
  profileInMembershipResponse,
} from "@/lib/profiles/profile-in-membership";
// The Booking requests settings; null clears the cap. Only the PATCH writes
// them, so a whole-profile save can never carry a stale copy back.
const bookingRequestFields = z
  .object({
    bookingMode: z.nativeEnum(BookingMode).optional(),
    isAcceptingRequests: z.boolean().optional(),
    maxOpenRequests: z.number().int().min(1).max(50).nullable().optional(),
    maxActivePlanClients: maxActivePlanClientsSchema.optional(),
  })
  .strict();

/**
 * `set` holds only the fields the user changed; `expect` holds the value the
 * screen showed for each of them. The write lands only while every expected
 * value still holds, so two tabs never silently undo each other.
 */
const bookingRequestSettingsSchema = z
  .object({ set: bookingRequestFields, expect: bookingRequestFields })
  .strict()
  .refine((data) => Object.keys(data.set).length > 0, {
    message: "Send at least one booking-request setting",
  })
  .refine((data) => Object.keys(data.set).every((key) => key in data.expect), {
    message: "Every changed setting needs the value it replaces",
  });

const BOOKING_SETTINGS_SELECT = {
  bookingMode: true,
  isAcceptingRequests: true,
  maxOpenRequests: true,
  maxActivePlanClients: true,
} as const;

/** The caller's own profile's owner, or the 401/403 response to return. */
async function authorizeOwner(
  id: string,
): Promise<{ userId: string } | NextResponse> {
  const session = await getSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const owner = await prisma.expertProfile.findUnique({
    where: { id },
    select: { userId: true },
  });
  if (!owner || owner.userId !== session.user.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
  }
  return owner;
}

const SITE_LINK_FIELDS = ["linkedinUrl", "twitterUrl", "githubUrl"] as const;

/**
 * The form sends every field, so a link stored before its rule would refuse each
 * save. One that comes back as it is stored is dropped, and an absent link is left alone.
 */
async function withoutUnchangedLinks(id: string, body: unknown) {
  const sent = z.record(z.string(), z.unknown()).safeParse(body);
  if (!sent.success || !SITE_LINK_FIELDS.some((field) => sent.data[field]))
    return body;
  const stored = await prisma.expertProfile.findUniqueOrThrow({
    where: { id },
    select: {
      twitterUrl: true,
      githubUrl: true,
      user: { select: { linkedinUrl: true } },
    },
  });
  const links = { ...stored, linkedinUrl: stored.user.linkedinUrl };
  return Object.fromEntries(
    Object.entries(sent.data).filter(
      ([key, value]) =>
        !SITE_LINK_FIELDS.some(
          (field) => field === key && value && value === links[field],
        ),
    ),
  );
}

/** The hours an expert read carries, enough to name them with a digest. */
interface DigestSource {
  scheduleType: AvailabilityDigestInput["scheduleType"];
  user: { timezone: string | null } | null;
  availabilityWindowsWeekly: AvailabilityDigestInput["weeklyRows"];
  availabilityWindowsCustom: AvailabilityDigestInput["customRows"];
}

/**
 * The GET's `data`: the public contract's parse without the custom dates that
 * have ended, plus, for the owner, the digest the settings page sends back with
 * an hours save. The digest names every stored row, ended ones too, as the save does.
 */
function expertPayload(
  expert: DigestSource | null,
  privileged: boolean,
  now: Date,
) {
  if (!expert) return null;
  const payload = expertPublicApiSchema.parse({
    ...expert,
    availabilityWindowsCustom: expert.availabilityWindowsCustom.filter(
      (window) => !hasCustomWindowEnded(window, now),
    ),
  });
  if (!privileged) return payload;
  return {
    ...payload,
    availabilityDigest: availabilityDigest({
      scheduleType: expert.scheduleType,
      profileZone: expert.user?.timezone ?? null,
      weeklyRows: expert.availabilityWindowsWeekly,
      customRows: expert.availabilityWindowsCustom,
    }),
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const malformed = malformedIdResponse(id);
    if (malformed) return malformed;

    // Check if user is authenticated (for own profile access)
    const session = await getSession();

    // First, get basic expert info to check access
    const basicExpert = await prisma.expertProfile.findUnique({
      where: { id },
      select: {
        userId: true,
        verificationStatus: true,
      },
    });

    if (!basicExpert) {
      return NextResponse.json({ error: "Expert not found" }, { status: 404 });
    }

    // Determine access level
    const isOwnProfile = session?.user?.id === basicExpert.userId;
    const isAdmin = session?.user?.role === "ADMIN";
    const isVerified = basicExpert.verificationStatus === "VERIFIED";

    // Block public access to unverified profiles
    if (!isVerified && !isOwnProfile && !isAdmin) {
      return NextResponse.json({ error: "Expert not found" }, { status: 404 });
    }

    // Determine which user fields to include based on access level
    const isPrivilegedAccess = isOwnProfile || isAdmin;

    // #726 — public viewers must not see ORG_ONLY plans surfaced via the
    // expert detail page. Privileged viewers (the expert
    // themselves + ADMIN) see everything; the public include narrows
    // to PUBLIC + ORG_AND_PUBLIC.
    const planVisibilityFilter:
      { visibility: { in: OrgPlanVisibility[] } } | undefined =
      isPrivilegedAccess
        ? undefined
        : { visibility: { in: ["PUBLIC", "ORG_AND_PUBLIC"] } };
    // 1:1 and mentorship plans also hide drafts (and archived
    // rows) from the public include.
    const oneOnOnePlanFilter = isPrivilegedAccess
      ? undefined
      : oneOnOnePlanDiscoverableWhere();

    // Fetch expert with appropriate user data
    const expert = await prisma.expertProfile.findUnique({
      relationLoadStrategy: "join",
      where: { id },
      select: {
        ...expertPublicScalars,
        // The plan-client limit is the owner's private setting.
        maxActivePlanClients: isPrivilegedAccess,
        // The settings uploaders show the current cover image and intro video.
        coverImagePath: isPrivilegedAccess,
        videoIntroPath: isPrivilegedAccess,
        videoIntroDurationSeconds: isPrivilegedAccess,
        user: isPrivilegedAccess
          ? {
              // Full user data for own profile or admin
              include: {
                workExperiences: {
                  orderBy: [{ isCurrent: "desc" }, { startDate: "desc" }],
                },
                educations: {
                  orderBy: { endYear: "desc" },
                },
                certifications: {
                  orderBy: { issueDate: "desc" },
                },
              },
            }
          : { select: publicProfileUserSelect },
        domain: true,
        subDomains: true,
        tags: true,
        availabilityWindowsWeekly: true,
        availabilityWindowsCustom: true,
        consultationPlans: {
          ...(oneOnOnePlanFilter && { where: oneOnOnePlanFilter }),
          include: { faqs: { orderBy: { order: "asc" } } },
        },
        mentorshipPlans: {
          ...(oneOnOnePlanFilter && { where: oneOnOnePlanFilter }),
          include: {
            mentorshipContents: {
              orderBy: { order: "asc" },
            },
            faqs: { orderBy: { order: "asc" } },
          },
        },
        webinarPlans: planVisibilityFilter
          ? { where: planVisibilityFilter }
          : true,
        classPlans: planVisibilityFilter
          ? { where: planVisibilityFilter }
          : true,
        reviews: {
          where: isPrivilegedAccess
            ? { deletedAt: null }
            : publicExpertReviewsWhere({ deletedAt: null }),
          select: { id: true, rating: true },
          orderBy: { id: "asc" },
          take: 5,
        },
      },
    });

    return NextResponse.json(
      // Zod output contract: fails closed if any statutory-PII key ever appears —
      // defense-in-depth over the select allowlist. (#946)
      { data: expertPayload(expert, isPrivilegedAccess, new Date()) },
      {
        headers: isPrivilegedAccess
          ? // Owner/admin payloads vary by session: never shared-cache them,
            // and tell caches the response depends on the cookie.
            {
              "Cache-Control": "private, no-store",
              Vary: "Cookie",
            }
          : {
              "Cache-Control":
                "public, s-maxage=60, stale-while-revalidate=300",
              // The payload depends on who is signed in, so the shared copy is keyed on the session cookie.
              "Netlify-Vary":
                "cookie=__Secure-better-auth.session_token|better-auth.session_token",
            },
      },
    );
  } catch (error) {
    return apiError({ tag: "[Expert.GET]", error, subsystem: "auth" });
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const ownerCheck = await authorizeOwner(id);
    if (ownerCheck instanceof NextResponse) return ownerCheck;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const requestData = await withoutUnchangedLinks(id, read.body);

    const validationResult = parseExpertSettingsSave(requestData);
    if (!validationResult.success) {
      const link = validationResult.error.issues.find(({ path }) =>
        SITE_LINK_FIELDS.some((field) => field === path[0]),
      );
      return NextResponse.json(
        {
          error: link?.message ?? "Validation failed",
          details: validationResult.error.format(),
        },
        { status: 400 },
      );
    }

    const data = validationResult.data;
    const { availability } = data;

    // A save of the hours alone carries no profile field, and writes none.
    const writeProfile = async (tx: Tx) => {
      if (!("domainId" in data)) return;
      const {
        description,
        experience,
        domainId,
        subDomainIds,
        tagIds,
        headline,
        websiteUrl,
        twitterUrl,
        githubUrl,
        videoIntroUrl,
        languages,
        toolsAndTechnologies,
        mentoringStyle,
        offeringFormats,
        // User-level field
        linkedinUrl,
      } = data;
      await tx.expertProfile.update({
        where: { id },
        data: {
          description,
          experience,
          domain: { connect: { id: domainId } },
          subDomains: { set: subDomainIds.map((id: string) => ({ id })) },
          tags: { set: tagIds.map((id: string) => ({ id })) },
          headline: headline ?? null,
          websiteUrl: websiteUrl || null,
          twitterUrl: twitterUrl === undefined ? undefined : twitterUrl || null,
          githubUrl: githubUrl === undefined ? undefined : githubUrl || null,
          videoIntroUrl: videoIntroUrl || null,
          languages: languages ?? [],
          toolsAndTechnologies: toolsAndTechnologies ?? [],
          mentoringStyle: mentoringStyle ?? null,
          offeringFormats: offeringFormats ?? [],
        },
      });
      // linkedinUrl lives on User, not ExpertProfile.
      if (linkedinUrl !== undefined) {
        await tx.user.update({
          where: { id: ownerCheck.userId },
          data: { linkedinUrl: linkedinUrl || null },
        });
      }
    };

    const preview =
      request.nextUrl.searchParams.get("preview") === "availability";
    const availabilityChanged = () =>
      NextResponse.json(
        {
          error: AVAILABILITY_CHANGED.message,
          code: AVAILABILITY_CHANGED.code,
        },
        { status: 409 },
      );

    // A save without hours (the Profile page) never reads or writes them.
    let uncoveredUpcoming: UncoveredUpcoming = NONE_UNCOVERED;
    if (!availability) {
      if (preview) {
        return NextResponse.json(
          { error: "Send the hours to preview." },
          { status: 400 },
        );
      }
      await prisma.$transaction(writeProfile);
    } else {
      const { scheduleType } = availability;
      // ----------------------------------------------------------------
      // Availability + scheduleType. Everything below the validation runs in
      // ONE Serializable transaction: the switch guard is re-read inside it
      // and the type flips through a CAS, so a booking that lands between the
      // pre-flight and the write is caught, and a crash can no longer leave
      // scheduleType flipped with the other type's rows still present (both
      // tables are replaced, as the onboarding sync does).
      // ----------------------------------------------------------------
      const existingExpert = await prisma.expertProfile.findUnique({
        where: { id },
        select: { scheduleType: true, user: { select: { timezone: true } } },
      });
      if (!existingExpert) {
        return NextResponse.json(
          { error: "Expert not found" },
          { status: 404 },
        );
      }
      // A stale page is told its hours changed before any refusal about what it sends.
      if ((await readAvailabilityDigest(prisma, id)) !== availability.digest) {
        return availabilityChanged();
      }
      const previousScheduleType = existingExpert.scheduleType;
      const switching = previousScheduleType !== scheduleType;

      const switchBlocked = (active: ActiveAppointmentsResult) =>
        NextResponse.json(
          {
            error: `Cannot switch schedule type while you have ${active.total} active appointment(s). Please complete or cancel them first.`,
            code: "SCHEDULE_SWITCH_BLOCKED",
            breakdown: active.breakdown,
            details: active.details,
          },
          { status: 400 },
        );

      // Pre-flight so the common refusal costs no transaction; re-checked in-tx.
      if (switching) {
        const active = await checkActiveAppointments(
          id,
          prisma,
          "scheduleSwitch",
        );
        if (active.hasActive) return switchBlocked(active);
      }

      // Build + validate the submitted set through the shared contract.
      const userTimezone = existingExpert.user?.timezone ?? null;
      const rowTimezone = resolveWeeklyTimezone(
        availability.weeklyTimezone ?? userTimezone,
      );
      let mergedWeekly: (Prisma.AvailabilityWindowWeeklyCreateManyInput & {
        startDay: DayOfWeek;
        startTimeUtc: number;
        endTimeUtc: number;
        utcOffsetMinutes: number;
      })[] = [];
      let mergedCustom: (Prisma.AvailabilityWindowCustomCreateManyInput & {
        startsAt: Date;
        endsAt: Date;
      })[] = [];

      if (scheduleType === ScheduleType.WEEKLY) {
        // Resolve the timezone offset once for all slots, through the one
        // resolver every write path shares.
        let utcOffsetMinutes: number;
        try {
          utcOffsetMinutes = resolveWeeklyUtcOffsetMinutes({
            profileTimezone: rowTimezone,
            callerSupplied: availability.utcOffsetMinutes ?? null,
          });
        } catch (error) {
          if (error instanceof WeeklyOffsetConflictError) {
            return NextResponse.json(
              { error: error.message, code: error.code },
              { status: 400 },
            );
          }
          throw error;
        }
        // dayOfWeekforStartTimeInUTC is the wire name the settings form still
        // sends; what it carries is the expert's LOCAL day.
        const zoneRefusal = weeklyZoneRefusal(rowTimezone);
        if (zoneRefusal) {
          return NextResponse.json(
            { error: zoneRefusal.message, code: zoneRefusal.code },
            { status: AVAILABILITY_REFUSAL_STATUS[zoneRefusal.code] },
          );
        }
        const weeklySlotData = (
          availability.availabilityWindowsWeekly ?? []
        ).map((slot) => {
          const row = {
            expertProfileId: id,
            startDay: slot.dayOfWeekforStartTimeInUTC,
            endDay: slot.dayOfWeekforEndTimeInUTC,
            startTimeUtc: dateToMinuteUtc(new Date(slot.startsAt)),
            endTimeUtc: dateToMinuteUtc(new Date(slot.endsAt)),
            utcOffsetMinutes,
          };
          return { ...row, ...weeklyLocalColumnsForSave(row, rowTimezone) };
        });
        const refusal = validateWeeklyWindows(weeklySlotData);
        if (refusal) {
          return NextResponse.json(
            {
              error: refusal.message,
              code: refusal.code,
              index: refusal.index,
            },
            { status: AVAILABILITY_REFUSAL_STATUS[refusal.code] },
          );
        }
        // Merge adjacent entries on their local columns.
        mergedWeekly = mergeAdjacentWeeklyRows(weeklySlotData);
      } else {
        // An unchanged window that has already ended is dropped, not refused
        // as PAST; a new past window still is.
        const existingCustom = await prisma.availabilityWindowCustom.findMany({
          where: { expertProfileId: id },
          select: { startsAt: true, endsAt: true },
        });
        const submittedCustom = (
          availability.availabilityWindowsCustom ?? []
        ).map((slot) => ({
          expertProfileId: id,
          startsAt: new Date(slot.startsAt),
          endsAt: new Date(slot.endsAt),
        }));
        const customSlotData = dropUnchangedPastWindows(
          submittedCustom,
          existingCustom,
        );
        const refusal = validateCustomWindows(customSlotData);
        if (refusal) {
          return NextResponse.json(
            {
              error: refusal.message,
              code: refusal.code,
              // The window's place in the list as submitted, so the form can name it.
              index:
                refusal.index === undefined
                  ? undefined
                  : submittedCustom.indexOf(customSlotData[refusal.index]),
            },
            { status: AVAILABILITY_REFUSAL_STATUS[refusal.code] },
          );
        }
        mergedCustom = mergeAdjacentCustomRows(customSlotData);
      }

      // The settings form asks first which bookings the new hours would leave
      // outside, and how many custom dates a weekly save removes; nothing is written.
      if (preview) {
        return NextResponse.json({
          preview: await previewNewlyUncovered(prisma, id, {
            scheduleType,
            weeklyRows: partitionWeeklyRows(
              mergedWeekly.map((row) => ({
                timezone: row.timezone ?? null,
                localStartDay: row.localStartDay ?? null,
                localStartMinutes: row.localStartMinutes ?? null,
                localEndDay: row.localEndDay ?? null,
                localEndMinutes: row.localEndMinutes ?? null,
              })),
            ).usable,
            customRows: mergedCustom,
          }),
        });
      }

      class SwitchBlockedInTx extends Error {
        constructor(readonly active: ActiveAppointmentsResult) {
          super("SCHEDULE_SWITCH_BLOCKED");
        }
      }
      class SwitchConflictInTx extends Error {}
      class AvailabilityChangedInTx extends Error {}

      try {
        await withSerializableRetry(() =>
          prisma.$transaction(
            async (tx) => {
              if (switching) {
                const active = await checkActiveAppointments(
                  id,
                  tx,
                  "scheduleSwitch",
                );
                if (active.hasActive) throw new SwitchBlockedInTx(active);
              }
              // The schedule these hours were edited from, read before the type flips.
              const current = await readAvailabilityDigest(tx, id);
              // Every save, same-type too: the rows below replace the type this
              // request read, so a type changed since then must refuse, not erase.
              const typeHeld = await tx.expertProfile.updateMany({
                where: { id, scheduleType: previousScheduleType },
                data: { scheduleType },
              });
              if (typeHeld.count === 0) throw new SwitchConflictInTx();
              // Hours changed since the page loaded them are never replaced.
              if (current !== availability.digest) {
                throw new AvailabilityChangedInTx();
              }

              await writeProfile(tx);

              // Replace BOTH tables — the dormant arm must not keep stale rows.
              await tx.availabilityWindowWeekly.deleteMany({
                where: { expertProfileId: id },
              });
              await tx.availabilityWindowCustom.deleteMany({
                where: { expertProfileId: id },
              });
              if (scheduleType === ScheduleType.WEEKLY) {
                await tx.availabilityWindowWeekly.createMany({
                  data: mergedWeekly,
                });
              } else {
                await tx.availabilityWindowCustom.createMany({
                  data: mergedCustom,
                });
              }

              // Shrink notice: which upcoming sessions now sit outside the new
              // hours. Reported, never refused — a booking is a contract, the
              // published hours are an offer for new ones.
              uncoveredUpcoming = (await settleAvailabilityWrite(tx, id))
                .uncoveredUpcoming;
            },
            {
              isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
              maxWait: 10_000,
              timeout: 15_000,
            },
          ),
        );
      } catch (error) {
        if (error instanceof SwitchBlockedInTx)
          return switchBlocked(error.active);
        if (error instanceof SwitchConflictInTx) {
          return NextResponse.json(
            {
              error:
                "Your schedule type changed in another tab. Reload and try again.",
              code: "SCHEDULE_SWITCH_CONFLICT",
            },
            { status: 409 },
          );
        }
        if (error instanceof AvailabilityChangedInTx) {
          return availabilityChanged();
        }
        throw error;
      }
    }

    // Headline, description, experience, domain and tags are all rendered on the
    // public profile and the directory cards, so an expert editing their profile
    // should see it live rather than wait out the ISR window.
    purgeExpertSurfaces(id);

    return NextResponse.json({ data: { id }, uncoveredUpcoming });
  } catch (error) {
    return apiError({ tag: "[Expert.PUT]", error, subsystem: "auth" });
  }
}

/**
 * PATCH — the Booking requests settings, and the only writer of them. A CAS on
 * the values the screen showed: a change made elsewhere since then answers
 * 409 SETTINGS_CHANGED with the current values instead of being overwritten.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const owner = await authorizeOwner(id);
    if (owner instanceof NextResponse) return owner;

    const read = await readJsonBody(request);
    if (read.error) return read.error;
    const parsed = bookingRequestSettingsSchema.safeParse(read.body);
    if (!parsed.success) {
      // The plan-client limit's own sentence; anything else is a stale or hand-built body.
      const limitIssue = parsed.error.issues.find((issue) =>
        issue.path.includes("maxActivePlanClients"),
      );
      return NextResponse.json(
        {
          error:
            limitIssue?.message ??
            "These booking settings could not be saved. Reload the page and try again.",
          details: parsed.error.format(),
        },
        { status: 400 },
      );
    }

    const { set, expect } = parsed.data;
    const expected = {
      ...("bookingMode" in set && { bookingMode: expect.bookingMode }),
      ...("isAcceptingRequests" in set && {
        isAcceptingRequests: expect.isAcceptingRequests,
      }),
      ...("maxOpenRequests" in set && {
        maxOpenRequests: expect.maxOpenRequests,
      }),
      ...("maxActivePlanClients" in set && {
        maxActivePlanClients: expect.maxActivePlanClients,
      }),
    };
    const written = await prisma.expertProfile.updateMany({
      where: { id, ...expected },
      data: set,
    });
    const data = await prisma.expertProfile.findUnique({
      where: { id },
      select: BOOKING_SETTINGS_SELECT,
    });
    if (written.count === 0) {
      return NextResponse.json(
        {
          error:
            "Your booking settings were changed somewhere else. Reload to see the latest, then try again.",
          code: "SETTINGS_CHANGED",
          data,
        },
        { status: 409 },
      );
    }
    // The public page shows whether the expert is taking requests.
    purgeExpertSurfaces(id);
    return NextResponse.json({ data });
  } catch (error) {
    return apiError({
      tag: "[Expert.PATCH]",
      error,
      subsystem: "experts",
    });
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getSession();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { id } = await params;

    // Verify the caller owns this expert profile
    // join-loading: allow write-path read (POST/PATCH/DELETE); joining it is a separate, named decision
    const ownerCheck = await prisma.expertProfile.findUnique({
      where: { id },
      select: {
        userId: true,
        deletedAt: true,
        // #781 §B / #2006 — earnings/organizationEarnings/payouts/TDS Restrict
        // this profile; a profile that ever moved money can only soft-delete.
        _count: {
          select: {
            earnings: true,
            organizationEarnings: true,
            payouts: true,
            tdsRecords: true,
          },
        },
      },
    });
    if (!ownerCheck || ownerCheck.userId !== session.user.id) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 403 });
    }
    if (ownerCheck.deletedAt) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    const hosted = await hostedBookingsForUser(prisma, session.user.id);
    if (hosted?.hasActive) {
      return NextResponse.json(
        {
          error:
            "Cannot delete expert profile while active or upcoming appointments exist.",
          code: "ACTIVE_APPOINTMENTS_BLOCK_DELETE",
          details: hosted.details,
        },
        { status: 400 },
      );
    }

    // A booking on any plan keeps the plan (Restrict), paid or not.
    const bookingCounts = await Promise.all([
      prisma.consultation.count({
        where: { consultationPlan: { expertProfileId: id } },
      }),
      prisma.mentorship.count({
        where: { mentorshipPlan: { expertProfileId: id } },
      }),
      prisma.webinar.count({ where: { webinarPlan: { expertProfileId: id } } }),
      prisma.class.count({ where: { classPlan: { expertProfileId: id } } }),
    ]);
    const hasMoneyHistory =
      ownerCheck._count.earnings +
        (ownerCheck._count.organizationEarnings ?? 0) +
        ownerCheck._count.payouts +
        ownerCheck._count.tdsRecords +
        bookingCounts.reduce((sum, n) => sum + n, 0) >
      0;

    if (hasMoneyHistory) {
      // Soft delete: financial rows (and the PAN they were withheld
      // against) survive for statutory retention. Slots go so nothing is
      // bookable; plans stay (historical bookings reference them) but the
      // browse/checkout surfaces filter deletedAt profiles out.
      // #1580 — the collaborations go with the profile: a deactivated
      // expert must not keep a share on every future settlement.
      const collaborationsRemoved = await prisma.$transaction(async (tx) => {
        await tx.availabilityWindowWeekly.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.availabilityWindowCustom.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.expertProfile.update({
          where: { id },
          data: { deletedAt: new Date() },
        });
        return endCollaborationsForUser(tx, session.user.id, {
          endedByUserId: session.user.id,
        });
      });
      await afterCollaborationEnded(collaborationsRemoved, "expert.deactivate");
      // The profile has just left the public surfaces, its quoted reviews included.
      purgeReviewSurfaces(id);
      return NextResponse.json({
        message: "Expert deactivated (financial history retained)",
        softDeleted: true,
      });
    }

    const membershipLinks = await prisma.orgMembership.count({
      where: { expertProfileId: id },
    });
    if (membershipLinks > 0) return profileInMembershipResponse();

    // No money ever moved — full hard delete is safe. The collaborator rows
    // cascade with the profile, so their plans are captured in the same
    // transaction as the deletes, before the profile goes (#1580).
    const hardRemoved = await prisma
      .$transaction(async (tx) => {
        // The expert row first, as every payout-account writer takes it, so the two never deadlock.
        await lockExpertPayoutDefault(tx, id);
        const removed = await endCollaborationsForUser(tx, session.user.id, {
          endedByUserId: session.user.id,
        });
        await tx.availabilityWindowWeekly.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.availabilityWindowCustom.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.consultationPlan.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.mentorshipPlan.deleteMany({
          where: { expertProfileId: id },
        });
        await tx.webinarPlan.deleteMany({ where: { expertProfileId: id } });
        await tx.classPlan.deleteMany({ where: { expertProfileId: id } });
        await tx.expertReview.deleteMany({
          where: { expertProfileId: id },
        });
        if (typeof tx.payoutAccount?.deleteMany === "function") {
          await tx.payoutAccount.deleteMany({
            where: { expertProfileId: id },
          });
        }
        await tx.expertProfile.delete({ where: { id } });
        return removed;
      })
      .catch((error: unknown) => {
        // A booking made since the count keeps its plan; nothing was deleted.
        // A membership key refusal is not a booking: the outer catch names it.
        if (isForeignKeyViolation(error) && !isMembershipRestrictError(error)) {
          return null;
        }
        throw error;
      });
    if (hardRemoved === null) {
      return NextResponse.json(
        {
          error:
            "A booking arrived while your profile was being deleted, so nothing was deleted. Try again, and the profile will be deactivated instead.",
          code: "BOOKING_HISTORY_BLOCKS_DELETE",
        },
        { status: 409 },
      );
    }
    await afterCollaborationEnded(hardRemoved, "expert.delete");
    purgeReviewSurfaces(id);
    return NextResponse.json({ message: "Expert deleted successfully" });
  } catch (error) {
    if (isMembershipRestrictError(error)) return profileInMembershipResponse();
    return apiError({ tag: "[Expert.DELETE]", error, subsystem: "auth" });
  }
}
