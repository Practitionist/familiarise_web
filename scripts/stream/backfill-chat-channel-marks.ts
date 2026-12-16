/**
 * One-off, after the `ChatChannel` migration is applied: writes a dirty mark for
 * every booking and plan whose chat already exists or should, so the chat job
 * creates their `ChatChannel` rows and reconciles them at its own bounded pace.
 *
 * Marks only: no `ChatChannel` row and no Stream call. One APPOINTMENT mark per
 * live appointment holding a DM-eligible consultation or subscription, or a
 * webinar or class that is scheduled or completed; one plan mark per plan with an
 * accepted collaborator. Re-running it only folds to the same rows again.
 *
 *   npx tsx scripts/stream/backfill-chat-channel-marks.ts           # dry run, counts only
 *   npx tsx scripts/stream/backfill-chat-channel-marks.ts --apply   # writes the marks
 */
import "dotenv/config";

import type { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import {
  markChatDirty,
  type ChatDirtyMarkInput,
} from "../../lib/stream/chat-channel/dirty-mark";
import {
  dmEligibleStatusFilter,
  excludeNonDmDirectBooking,
  OPENABLE_EVENT_STATUSES,
} from "../../lib/stream/dm-eligibility-statuses";

export const BACKFILL_BATCH = 500;

export interface BackfillResult {
  apply: boolean;
  appointmentMarks: number;
  planMarks: number;
}

/** A live appointment whose chat the reconciler must look at. */
export function chatBackfillAppointmentWhere(): Prisma.AppointmentWhereInput {
  const eligibleDirect = {
    status: dmEligibleStatusFilter(),
    ...excludeNonDmDirectBooking(),
  };
  const openEvent = { status: { in: [...OPENABLE_EVENT_STATUSES] } };
  return {
    deletedAt: null,
    OR: [
      { consultation: { is: eligibleDirect } },
      { mentorship: { is: eligibleDirect } },
      { webinar: { is: openEvent } },
      { class: { is: openEvent } },
    ],
  };
}

const withAcceptedCollaborator = {
  collaborators: { some: { status: "ACCEPTED" as const } },
};

type Page = (after: string | null) => Promise<{ id: string }[]>;

async function eachPage(
  page: Page,
  onPage: (ids: string[]) => Promise<void>,
): Promise<number> {
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const rows = await page(after);
    if (rows.length === 0) return total;
    const ids = rows.map((row) => row.id);
    await onPage(ids);
    total += ids.length;
    after = ids[ids.length - 1];
    if (rows.length < BACKFILL_BATCH) return total;
  }
}

const keyset = (after: string | null) => ({
  orderBy: { id: "asc" as const },
  take: BACKFILL_BATCH,
  select: { id: true },
  ...(after ? { cursor: { id: after }, skip: 1 } : {}),
});

async function writeMarks(
  apply: boolean,
  marks: ChatDirtyMarkInput[],
): Promise<void> {
  if (!apply || marks.length === 0) return;
  await prisma.$transaction((tx) => markChatDirty(tx, marks));
}

/** Writes (or, without `apply`, only counts) the marks, a batch at a time. */
export async function backfillChatChannelMarks(opts: {
  apply: boolean;
}): Promise<BackfillResult> {
  const { apply } = opts;
  const appointmentMarks = await eachPage(
    (after) =>
      prisma.appointment.findMany({
        where: chatBackfillAppointmentWhere(),
        ...keyset(after),
      }),
    (ids) =>
      writeMarks(
        apply,
        ids.map((scopeId) => ({ scope: "APPOINTMENT", scopeId })),
      ),
  );
  const webinarPlans = await eachPage(
    (after) =>
      prisma.webinarPlan.findMany({
        where: withAcceptedCollaborator,
        ...keyset(after),
      }),
    (ids) =>
      writeMarks(
        apply,
        ids.map((scopeId) => ({ scope: "WEBINAR_PLAN", scopeId })),
      ),
  );
  const classPlans = await eachPage(
    (after) =>
      prisma.classPlan.findMany({
        where: withAcceptedCollaborator,
        ...keyset(after),
      }),
    (ids) =>
      writeMarks(
        apply,
        ids.map((scopeId) => ({ scope: "CLASS_PLAN", scopeId })),
      ),
  );
  return { apply, appointmentMarks, planMarks: webinarPlans + classPlans };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply")) {
    throw new Error("Usage: backfill-chat-channel-marks.ts [--apply]");
  }
  const result = await backfillChatChannelMarks({
    apply: args.includes("--apply"),
  });
  console.log(
    `${result.apply ? "Wrote" : "Would write"} ${result.appointmentMarks} appointment mark(s) and ${result.planMarks} plan mark(s)`,
  );
}

if (require.main === module) {
  main()
    .catch((error: unknown) => {
      console.error(error);
      process.exitCode = 1;
    })
    .finally(() => prisma.$disconnect());
}
