/** What one booking's operator page says besides the booking itself. */
import { orgFundedLegsWhere } from "@/lib/payments/org-funded";
import prisma from "@/lib/prisma";
import { visibleRecordingWhere } from "@/lib/booking/payer-attendance";

/** The program that paid for it, for `programs.read`; none when the member paid. */
export async function readBookingProgram(orgId: string, appointmentId: string) {
  const use = await prisma.bookingUtilization.findFirst({
    relationLoadStrategy: "join",
    where: {
      payment: { appointmentId, ...orgFundedLegsWhere() },
      programAssignment: {
        program: { contract: { organizationId: orgId } },
      },
    },
    orderBy: { createdAt: "desc" },
    select: {
      programAssignment: {
        select: { program: { select: { name: true } } },
      },
    },
  });
  return use?.programAssignment.program.name ?? null;
}

/**
 * How many files and recordings the booking has, and nothing about them:
 * the Library's counts for `operations.read`.
 */
export async function countBookingContent(
  orgId: string,
  appointmentId: string,
) {
  const visible = await visibleRecordingWhere(
    prisma,
    orgId,
    { id: appointmentId },
    new Date(),
  );
  const [documents, recordings] = await Promise.all([
    prisma.appointmentDocument.findMany({
      where: { appointmentId, deletedAt: null },
      select: { id: true, rootDocumentId: true },
    }),
    prisma.recording.count({
      where: {
        status: { notIn: ["FAILED", "EXPIRED"] },
        meeting: { occurrence: { AND: [{ appointmentId }, visible] } },
      },
    }),
  ]);
  return {
    files: new Set(documents.map((d) => d.rootDocumentId ?? d.id)).size,
    recordings,
  };
}
