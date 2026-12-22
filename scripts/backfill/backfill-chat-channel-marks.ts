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
 * `--list-unmanaged` reads Stream only and prints the managed channels that have
 * no `ChatChannel` row; it writes and deletes nothing.
 *
 *   npx tsx scripts/backfill/backfill-chat-channel-marks.ts                    # dry run, counts only
 *   npx tsx scripts/backfill/backfill-chat-channel-marks.ts --apply            # writes the marks
 *   npx tsx scripts/backfill/backfill-chat-channel-marks.ts --list-unmanaged   # read-only listing
 */
import "dotenv/config";

import type { Prisma } from "@prisma/client";
import type { Channel, ChannelFilters } from "stream-chat";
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
import {
  getStreamChatClient,
  withStreamCircuitBreaker,
} from "../../lib/stream-client";
import { STREAM_QUERY_CHANNELS_LIMIT } from "../../lib/stream/batch";
import { isManagedChannel } from "../../lib/stream-channel-ids";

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

/**
 * Managed channels Stream holds with no `ChatChannel` row, as `type:id`. Pages
 * by `created_at` (Stream's offset stops at 1,000); a page that adds nothing new ends a type.
 */
export async function listUnmanagedChannels(): Promise<string[]> {
  const unmanaged: string[] = [];
  for (const type of ["messaging", "team"] as const) {
    const seen = new Set<string>();
    let from: string | null = null;
    for (;;) {
      const filter: ChannelFilters = {
        type,
        ...(from ? { created_at: { $gte: from } } : {}),
      };
      const page: Channel[] = await withStreamCircuitBreaker(() =>
        getStreamChatClient().queryChannels(filter, [{ created_at: 1 }], {
          limit: STREAM_QUERY_CHANNELS_LIMIT,
          state: false,
          watch: false,
          presence: false,
        }),
      );
      const fresh = page.filter((c) => !seen.has(c.cid));
      if (fresh.length === 0) break;
      for (const c of fresh) seen.add(c.cid);
      const managed = fresh.flatMap((c) =>
        c.id && isManagedChannel(c.id) ? [{ cid: c.cid, id: c.id }] : [],
      );
      const rows = await prisma.chatChannel.findMany({
        where: { streamChannelId: { in: managed.map((c) => c.id) } },
        select: { streamChannelId: true },
      });
      const known = new Set(rows.map((r) => r.streamChannelId));
      for (const c of managed) {
        if (!known.has(c.id)) unmanaged.push(c.cid);
      }
      from = String(page[page.length - 1].data?.created_at ?? "");
      if (page.length < STREAM_QUERY_CHANNELS_LIMIT || !from) break;
    }
  }
  return unmanaged;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--list-unmanaged") {
    const unmanaged = await listUnmanagedChannels();
    for (const cid of unmanaged) console.log(cid);
    console.log(
      `${unmanaged.length} managed channel(s) with no ChatChannel row`,
    );
    return;
  }
  if (args.some((arg) => arg !== "--apply")) {
    throw new Error(
      "Usage: backfill-chat-channel-marks.ts [--apply | --list-unmanaged]",
    );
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
