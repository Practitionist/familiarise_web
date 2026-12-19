import { withOpsAction } from "@/lib/backoffice/ops-action-log";
import {
  prepareStaffComplaint,
  recordStaffComplaintTx,
} from "@/lib/support/staff-complaint";
import { StaffComplaintShape } from "@/schemas/staff-complaint";

/** Staff record a grievance or privacy complaint taken by phone or email; it becomes the complainant's own case. */
export const POST = withOpsAction(
  "tickets.manage",
  "support.complaint.record",
  StaffComplaintShape,
  {
    mode: "tx",
    run: async (tx, { body, actor }) => {
      const recorded = await recordStaffComplaintTx(tx, body, actor.userId);
      return {
        target: { kind: "SupportCase", id: recorded.id },
        response: recorded,
        status: 201,
        before: { caseId: null },
        after: {
          caseId: recorded.id,
          category: body.category,
          channel: body.channel,
        },
        correlationId: `support-case:${recorded.id}`,
      };
    },
  },
  { precheck: prepareStaffComplaint },
);
