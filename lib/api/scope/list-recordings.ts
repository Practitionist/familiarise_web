/**
 * Shared list-recordings query for the #674 / B1-hybrid scope split.
 * `Recording.organizationId` is denormalized from the parent appointment
 * (kept in sync by checkout + the backfill script). Listing by org is
 * a single-hop lookup instead of joining through Meeting →
 * AppointmentOccurrence → Appointment.
 */

import prisma from "@/lib/prisma";
import type { Prisma, RecordingStatus } from "@prisma/client";
import { visibleRecordingWhere } from "@/lib/booking/payer-attendance";
import { playbackAccess } from "@/lib/stream/recording-slots";
import {
  NOT_COLLABORATOR_ROW,
  paidParticipant,
} from "@/lib/booking/participants";
import type { Scope } from "./parse";
import { assertNeverScope, ORG_SCOPE_READABLE_STATUSES } from "./parse";

export interface ListRecordingsParams {
  scope: Scope;
  userId: string;
  status?: RecordingStatus;
  page?: number;
  perPage?: number;
}

/**
 * #946 select-allowlist, applied to the scope split.
 *
 * The `org` arm below carries NO participant filter — it returns every
 * recording made under the organization, for every member. So what it selects
 * is what an operator can read about a session they were not in. `include`
 * shipped the whole row, which meant `recordingUrl` (plus the Supabase mirror,
 * the thumbnail, the preview clip and the Stream ids that resolve to the same
 * media) reached anyone holding `operations.read` — OWNER, MAINTAINER, MANAGER
 * and SUPPORT. The org table renders none of it; the JSON carried it anyway.
 *
 * ADR 20 draws the line: the organization may see THAT a session happened, not
 * what happened in it. These two objects are that line in code — the metadata
 * select is the org's view, and only the two people on the appointment get the
 * media itself.
 */
const recordingMetadataSelect = {
  id: true,
  title: true,
  status: true,
  durationInMinutes: true,
  recordedAt: true,
  createdAt: true,
  organizationId: true,
  meeting: {
    select: {
      id: true,
      occurrence: {
        select: {
          appointment: {
            select: { id: true, appointmentType: true, organizationId: true },
          },
        },
      },
    },
  },
  organization: { select: { id: true, name: true, slug: true } },
} satisfies Prisma.RecordingSelect;

/**
 * Participant arms only. Never select `recordingUrl`, `storagePath` or Stream ids:
 * playback goes through `GET /api/stream/recordings/[id]`, which applies the access rules.
 */
const recordingParticipantSelect = {
  ...recordingMetadataSelect,
  // The session's ordinal: the playback rule that decides the preview reads it.
  meeting: {
    select: {
      id: true,
      occurrence: {
        select: {
          ordinal: true,
          appointment: {
            select: { id: true, appointmentType: true, organizationId: true },
          },
        },
      },
    },
  },
  thumbnailUrl: true,
  streamUrlExpiresAt: true,
  storageType: true,
  fileSize: true,
  codec: true,
  resolution: true,
  transferredAt: true,
} satisfies Prisma.RecordingSelect;

type RecordingMetadata = Prisma.RecordingGetPayload<{
  select: typeof recordingMetadataSelect;
}>;
/** The client maps `fileSize` (BigInt in Postgres) to a number. */
type RecordingWithMedia = Omit<
  Prisma.RecordingGetPayload<{ select: typeof recordingParticipantSelect }>,
  "fileSize"
> & { fileSize: number | null };

/**
 * Media fields are optional on purpose: a caller that wants `recordingUrl` has
 * to handle its absence, which is how the type system carries the scope rule
 * to consumers instead of leaving it to whoever reads this file next.
 */
export type ScopedRecording = RecordingMetadata &
  Partial<Omit<RecordingWithMedia, keyof RecordingMetadata>>;

export interface ListRecordingsResult {
  items: ScopedRecording[];
  total: number;
  page: number;
  perPage: number;
}

import { buildUserAppointmentAccessOr } from "./list-documents";
import { orgOwnedAppointmentWhere } from "./list-appointments";

/** Own appointments, plus every run of a shared-recordings webinar plan the caller holds a seat in. */
function recordingAppointmentAccessOr(
  userId: string,
): Prisma.AppointmentWhereInput[] {
  return [
    ...buildUserAppointmentAccessOr(userId),
    // An extra session is listed to whoever its class or mentorship is.
    { extraOf: { is: { OR: buildUserAppointmentAccessOr(userId) } } },
    {
      webinar: {
        webinarPlan: {
          shareRecordingsWithAllAttendees: true,
          webinars: {
            some: {
              appointment: {
                // The room's seat rule, as playback: a seat not paid for, or released, lists nothing.
                participants: {
                  some: { ...paidParticipant(userId), ...NOT_COLLABORATOR_ROW },
                },
              },
            },
          },
        },
      },
    },
  ];
}

function buildWhere(params: ListRecordingsParams): Prisma.RecordingWhereInput {
  const base: Prisma.RecordingWhereInput = {
    ...(params.status && { status: params.status }),
  };
  if (params.scope.kind === "personal") {
    return {
      ...base,
      organizationId: null,
      meeting: {
        occurrence: {
          appointment: {
            OR: recordingAppointmentAccessOr(params.userId),
          },
        },
      },
    };
  }
  if (params.scope.kind === "org") {
    return {
      ...base,
      // A recording belongs to the org that owns its booking, on the same
      // grounds as the org's appointment list (readable org included).
      meeting: {
        occurrence: {
          appointment: orgOwnedAppointmentWhere(params.scope.orgId),
        },
      },
    };
  }
  // `orgMember` = ONE member's own rows within an org. It must never fall
  // through to the unfiltered `base` below: that arm is the `all` scope
  // (admin/staff), and reaching it with an orgMember scope would return the
  // whole platform. `resolveOrgScope` now downgrades a non-operator's
  // ?orgScope=<orgId> to this kind, so the fall-through is live, not latent.
  if (params.scope.kind === "orgMember") {
    return {
      ...base,
      organizationId: params.scope.orgId,
      organization: { is: { status: { in: ORG_SCOPE_READABLE_STATUSES } } },
      meeting: {
        occurrence: {
          appointment: {
            OR: recordingAppointmentAccessOr(params.scope.userId),
          },
        },
      },
    };
  }

  // Explicit rather than a fall-through: `base` alone is the admin/staff arm,
  // so an unhandled kind reaching it would return every tenant's rows.
  if (params.scope.kind === "all") return base;

  return assertNeverScope(params.scope);
}

export async function listRecordingsScoped(
  params: ListRecordingsParams,
): Promise<ListRecordingsResult> {
  const page = Math.max(1, params.page ?? 1);
  const perPage = Math.min(100, Math.max(1, params.perPage ?? 20));
  const { scope } = params;
  const where: Prisma.RecordingWhereInput =
    scope.kind === "org"
      ? {
          AND: [
            buildWhere(params),
            // A recording tells that its session was held, so a payer's waits for the verdict.
            {
              meeting: {
                occurrence: await visibleRecordingWhere(
                  prisma,
                  scope.orgId,
                  orgOwnedAppointmentWhere(scope.orgId),
                  new Date(),
                ),
              },
            },
          ],
        }
      : buildWhere(params);

  // `personal` and `orgMember` are the arms whose `where` pins the caller as a
  // participant on the appointment. Only those get the media. `org` sees the
  // whole organization's recordings and `all` is the admin/staff union — both
  // are reading other people's sessions, so both stop at metadata.
  const isParticipantScope =
    params.scope.kind === "personal" || params.scope.kind === "orgMember";

  const [total, items] = await prisma.$transaction([
    prisma.recording.count({ where }),
    prisma.recording.findMany({
      where,
      select: isParticipantScope
        ? recordingParticipantSelect
        : recordingMetadataSelect,
      orderBy: { recordedAt: "desc" },
      take: perPage,
      skip: (page - 1) * perPage,
    }),
  ]);

  if (!isParticipantScope) return { items, total, page, perPage };
  // Only the participant select carries the session's ordinal; a row without it is not asked about and gets no preview.
  const access = await playbackAccess(
    params.userId,
    items.flatMap((row) => {
      const { occurrence } = row.meeting;
      return "ordinal" in occurrence && typeof occurrence.ordinal === "number"
        ? [
            {
              id: row.id,
              appointmentId: occurrence.appointment.id,
              ordinal: occurrence.ordinal,
              expired: row.status === "EXPIRED",
            },
          ]
        : [];
    }),
  );
  // A row the caller could not play is still listed, without its thumbnail.
  return {
    items: items.map((row) =>
      access.get(row.id)?.allowed ? row : stripMedia(row),
    ),
    total,
    page,
    perPage,
  };
}

function stripMedia(item: ScopedRecording): ScopedRecording {
  return {
    ...item,
    thumbnailUrl: null,
  };
}
