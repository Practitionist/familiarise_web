import type { ChatDirtyScope } from "@prisma/client";
import { scheduleAfter } from "@/lib/api/after-safe";

/** After a commit that marked a scope: a best-effort first pass, which the chat job finishes. */
export function scheduleChatPass(
  scope: ChatDirtyScope,
  scopeId: string,
): Promise<void> {
  return scheduleAfter(async () => {
    const { reconcileChatScopeNow } = await import("./reconcile");
    await reconcileChatScopeNow(scope, scopeId);
  }, "chat-channel.after-commit");
}
