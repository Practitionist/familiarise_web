import { OperatorAppointmentsClient } from "@/components/dashboard/shared/OperatorAppointmentsClient";
import { OperatorAppointmentsPage } from "@/components/dashboard/shared/OperatorAppointmentsPage";
import { requireBackofficePage } from "@/lib/auth-guard";

/** Platform-wide appointment triage, for both trees. */
export default async function BackofficeAppointmentsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page's own gate: hiding a sidebar item is not access control.
  await requireBackofficePage("appointments.manage", (await params).tree);
  // Platform-wide by design: operators triage every tenant. Stated
  // explicitly so the widest scope on the platform is never a default.
  return (
    <OperatorAppointmentsPage scope={{ kind: "all" }}>
      <OperatorAppointmentsClient />
    </OperatorAppointmentsPage>
  );
}
