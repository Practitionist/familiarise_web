import { OperatorAppointmentsClient } from "@/components/dashboard/shared/OperatorAppointmentsClient";
import { OperatorAppointmentsPage } from "@/components/dashboard/shared/OperatorAppointmentsPage";
import type { OrphanFiles } from "@/components/dashboard/backoffice/recordings/RecordingsPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import {
  ORPHAN_DELETE_SURFACE,
  refusedOrphanCursors,
} from "@/lib/backoffice/refused-orphan-pages";
import { reportSentryError } from "@/lib/observability/report";

/** Whether any storage files wait for review; an unreadable checkpoint says so rather than hiding them. */
async function orphanFiles(): Promise<OrphanFiles> {
  try {
    return (await refusedOrphanCursors()).length > 0 ? "some" : "none";
  } catch (error) {
    reportSentryError(error, {
      subsystem: "stream",
      op: "recording-orphans.checkpoint",
    });
    return "unreadable";
  }
}

/** Platform-wide appointment triage, for both trees; recordings are its last tab. */
export default async function BackofficeAppointmentsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  // The page's own gate: hiding a sidebar item is not access control.
  const { cap } = await requireBackofficePage(
    "appointments.manage",
    (await params).tree,
  );
  // The recordings tab is read-only here; playback stays on the audited route.
  const recordings = can(cap, "recordings.read")
    ? {
        orphanFiles: await orphanFiles(),
        canDeleteOrphans: can(cap, ORPHAN_DELETE_SURFACE),
      }
    : undefined;
  // Platform-wide by design: operators triage every tenant. Stated
  // explicitly so the widest scope on the platform is never a default.
  return (
    <OperatorAppointmentsPage scope={{ kind: "all" }}>
      <OperatorAppointmentsClient recordings={recordings} />
    </OperatorAppointmentsPage>
  );
}
