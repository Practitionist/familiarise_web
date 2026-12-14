import { z } from "zod";

import prisma from "@/lib/prisma";
import { searchId } from "@/schemas/common/id";

import type { PersonRef } from "./money-list-schemas";

/** The one key of a refund's stored metadata the console reads: who started it. */
const initiator = z
  .object({ initiatedByUserId: z.string().nullish() })
  .passthrough();

/** Stored metadata is free text: only a value shaped like an id is read as a user id. */
function initiatorId(metadata: unknown): string | null {
  const parsed = initiator.safeParse(metadata);
  const userId = parsed.success ? parsed.data.initiatedByUserId : null;
  return userId ? searchId(userId) : null;
}

/**
 * Who started each refund, in one read for the whole page. A refund the
 * platform started, or whose starter is gone, has no entry.
 */
export async function refundRequesters(
  rows: readonly { id: string; metadata: unknown }[],
): Promise<Map<string, PersonRef>> {
  const starter = new Map<string, string>();
  for (const row of rows) {
    const userId = initiatorId(row.metadata);
    if (userId) starter.set(row.id, userId);
  }
  if (starter.size === 0) return new Map();
  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(starter.values())] } },
    select: { id: true, name: true, email: true },
  });
  const byId = new Map(users.map((user) => [user.id, user]));
  const requesters = new Map<string, PersonRef>();
  for (const [refundId, userId] of starter) {
    const user = byId.get(userId);
    if (user) requesters.set(refundId, user);
  }
  return requesters;
}
