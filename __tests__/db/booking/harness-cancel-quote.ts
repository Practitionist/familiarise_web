/** The refund a cancel dialog shows the signed-in user, read through the real preview. */
import { GET as preview } from "../../../app/api/appointments/[appointmentId]/cancel/preview/route";
import { shownQuoteBody } from "../../../lib/appointments/cancel-requote";
import { CancelRefundPreviewSchema } from "../../../schemas/appointments";

const readPreview = (appointmentId: string) =>
  preview(
    new Request(
      `http://localhost/api/appointments/${appointmentId}/cancel/preview`,
    ),
    { params: Promise.resolve({ appointmentId }) },
  );

/** What the real cancel preview answers the signed-in user. */
export const previewedCancel = async (appointmentId: string) =>
  CancelRefundPreviewSchema.parse(
    await (await readPreview(appointmentId)).json(),
  );

/** The cancel body fields that confirm the refund shown now; none when the preview refuses the cancel. */
export async function shownCancelBody(appointmentId: string) {
  const res = await readPreview(appointmentId);
  if (res.status === 409) return {};
  const shown = CancelRefundPreviewSchema.parse(await res.json());
  return shown.paid === false ? {} : shownQuoteBody(shown);
}
