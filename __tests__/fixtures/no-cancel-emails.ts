/** For a cancel-door suite on a mocked database: the booking emails with the cancellation staging nothing, or handed to `stage`. What it says is pinned on real rows. */
import { vi } from "vitest";

export async function noCancelEmails(
  stage: (...args: unknown[]) => void = () => undefined,
): Promise<object> {
  const booking = await vi.importActual<
    typeof import("../../lib/email/senders/booking")
  >("../../lib/email/senders/booking");
  return {
    ...booking,
    prepareAppointmentCancelledEmail: async () => null,
    stageAppointmentCancelledEmailOrAbort: async (...args: unknown[]) => {
      stage(...args);
      return [];
    },
  };
}
