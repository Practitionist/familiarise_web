import type { ChatDirtyScope } from "@prisma/client";
import type { Tx } from "@/lib/prisma";
import { newId } from "@/lib/ids/new-id";

export interface ChatDirtyMarkInput {
  scope: ChatDirtyScope;
  scopeId: string;
  /** Narrows an appointment, plan or organisation mark to one person's channels. */
  userId?: string | null;
}

/** The mark for a plan's team, event and presenter chats, narrowed to one collaborator when named. */
export function planChatMark(
  ref: { planType: "webinar" | "class"; planId: string },
  userId?: string | null,
): ChatDirtyMarkInput {
  return {
    scope: ref.planType === "webinar" ? "WEBINAR_PLAN" : "CLASS_PLAN",
    scopeId: ref.planId,
    userId: userId ?? null,
  };
}

/** Records that these chats may have changed, inside the caller's transaction; an insert never conflicts. */
export async function markChatDirty(
  tx: Pick<Tx, "chatChannelDirtyMark">,
  marks: ChatDirtyMarkInput[],
): Promise<void> {
  if (marks.length === 0) return;
  await tx.chatChannelDirtyMark.createMany({
    data: marks.map((m) => ({
      id: newId(),
      scope: m.scope,
      scopeId: m.scopeId,
      userId: m.userId ?? null,
    })),
  });
}
