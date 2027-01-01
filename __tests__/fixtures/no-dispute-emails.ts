/** For a dispute-settlement suite on a mocked database: the money emails, with the dispute notice staging nothing. Its staging is pinned in the dispute notice suites. */
import { vi } from "vitest";
export async function noDisputeEmails(): Promise<object> {
  return {
    ...(await vi.importActual<typeof import("../../lib/email/senders/money")>(
      "../../lib/email/senders/money",
    )),
    stageDisputeNoticeEmail: async () => [],
  };
}
