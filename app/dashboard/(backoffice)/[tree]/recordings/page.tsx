import type { Metadata } from "next";

import {
  RecordingsPage,
  type OrphanFiles,
} from "@/components/dashboard/backoffice/recordings/RecordingsPage";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import {
  ORPHAN_DELETE_SURFACE,
  refusedOrphanCursors,
} from "@/lib/backoffice/refused-orphan-pages";
import { reportSentryError } from "@/lib/observability/report";

export const metadata: Metadata = { title: "Recordings — Familiarise" };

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

/**
 * The state of every recording and upload session, read-only; playback stays
 * on the audited route. The list is read, and audited, by its own route.
 */
export default async function BackofficeRecordingsPage({
  params,
}: Readonly<{ params: Promise<{ tree: string }> }>) {
  const { cap } = await requireBackofficePage(
    "recordings.read",
    (await params).tree,
  );
  return (
    <RecordingsPage
      orphanFiles={await orphanFiles()}
      canDeleteOrphans={can(cap, ORPHAN_DELETE_SURFACE)}
    />
  );
}
