import type { Metadata } from "next";
import Link from "next/link";

import {
  FileViewer,
  FileViewerError,
  FileViewerNotice,
} from "@/components/documents/FileViewer";
import { PRIMARY } from "@/components/explore/details/styles";
import { requireApiAuth } from "@/lib/auth-helpers";
import { authorizeAppointmentDocument } from "@/lib/documents/file-access";
import { getDocumentViewerUrl } from "@/lib/documents/urls";
import { cn } from "@/utils/tailwind";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Document",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default async function DocumentViewerPage({
  params,
}: Readonly<{ params: Promise<{ documentId: string }> }>) {
  const { documentId } = await params;
  const callbackPath = getDocumentViewerUrl(documentId);
  const auth = await requireApiAuth();
  if (auth.error) {
    // A privileged account without 2FA can otherwise open customer files
    // through this page, which lives outside the back-office layout guard.
    if (auth.error.status === 428) {
      return (
        <FileViewerNotice
          title="Turn on two-step sign-in first"
          description="Our team’s accounts need it before they can open a customer’s file."
        >
          <Link
            href="/auth/two-factor/setup"
            className={cn(PRIMARY, "w-full sm:w-auto")}
          >
            Set it up
          </Link>
        </FileViewerNotice>
      );
    }
    const code =
      auth.error.status === 403
        ? "FORBIDDEN"
        : auth.error.status >= 500
          ? "SERVER_ERROR"
          : "UNAUTHORIZED";
    return <FileViewerError code={code} callbackPath={callbackPath} />;
  }
  const access = await authorizeAppointmentDocument(
    auth.session.user.id,
    documentId,
  );
  return <FileViewer access={access} callbackPath={callbackPath} />;
}
