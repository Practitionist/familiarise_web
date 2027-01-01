/** For a dispute-settlement suite on a mocked database: the money emails with the dispute notice staging nothing. Its staging is pinned in the dispute notice suites. */
import { vi } from "vitest";

export async function noDisputeEmails(): Promise<object> {
  const money = await vi.importActual<
    typeof import("../../lib/email/senders/money")
  >("../../lib/email/senders/money");
  return { ...money, stageDisputeNoticeEmail: async () => [] };
}
