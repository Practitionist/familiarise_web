import "server-only";

import Image from "next/image";
import Link from "next/link";
import { Download, FileText } from "lucide-react";
import type { ReactNode } from "react";

import {
  OUTLINE,
  PRIMARY,
  TEXT_LINK,
} from "@/components/explore/details/styles";
import {
  BackLink,
  H3,
  TASK_TITLE,
  TaskActions,
  TaskColumn,
} from "@/components/marketing/Reading";
import { PALETTES } from "@/components/marketing/palettes";
import { WRAP } from "@/components/marketing/Section";
import { Shell } from "@/components/marketing/Shell";
import { goLibraryHref } from "@/lib/dashboard/go";
import {
  signAuthorizedFile,
  type FileAccessOutcome,
} from "@/lib/documents/file-access";
import {
  friendlyFileError,
  type FileErrorCode,
} from "@/lib/documents/file-errors";
import { cn } from "@/utils/tailwind";

/** Embeds and download links outlive a slow page load but not a parked tab. */
const VIEWER_LINK_TTL_SECONDS = 300;

/** A whole page has room to say more than the shared toast copy does. */
const PAGE_COPY: Partial<
  Record<FileErrorCode, { title: string; description: string }>
> = {
  UNAUTHORIZED: {
    title: "Sign in to open this file",
    description: "It belongs to a booking, so we need to know it’s you.",
  },
  FORBIDDEN: {
    title: "This file isn’t shared with you",
    description:
      "It belongs to a booking you’re not part of. If you use more than one email with us, sign in with the other one.",
  },
  NOT_FOUND: {
    title: "This file was deleted",
    description:
      "The person who uploaded it took it away. If you still need it, ask them in the booking’s chat.",
  },
  STORAGE_UNAVAILABLE: {
    title: "We couldn’t load this file",
    description: "The file is safe. Please try again in a minute.",
  },
};

/** Where the reader goes back to. */
export interface WayBack {
  href: string;
  label: string;
}

/** A booking's file leads back to its session; a plan's material to the reader's list. */
function wayBack(
  appointmentId: string | null,
  viewerIsUploader: boolean,
): WayBack {
  if (appointmentId) {
    return {
      href: `/dashboard/go/auto/appointments/${encodeURIComponent(appointmentId)}/documents`,
      label: "Back to the session",
    };
  }
  return viewerIsUploader
    ? { href: "/dashboard", label: "Go to your dashboard" }
    : { href: goLibraryHref(), label: "Go to your library" };
}

/** One message about a file and the next step. */
export function FileViewerNotice({
  title,
  description,
  children,
}: Readonly<{ title: string; description: string; children?: ReactNode }>) {
  return (
    <Shell palette={PALETTES.blush}>
      <TaskColumn>
        <h1 className={TASK_TITLE}>{title}</h1>
        <p className="mt-4 text-lg">{description}</p>
        <TaskActions>{children}</TaskActions>
      </TaskColumn>
    </Shell>
  );
}

export function FileViewerError({
  code,
  viewerIsUploader = false,
  viewerRole,
  callbackPath,
  back,
}: Readonly<{
  code: FileErrorCode;
  viewerIsUploader?: boolean;
  viewerRole?: "learner" | "expert";
  callbackPath: string;
  back?: WayBack;
}>) {
  const copy =
    PAGE_COPY[code === "GONE" ? "NOT_FOUND" : code] ??
    friendlyFileError(code, {
      isUploader: viewerIsUploader,
      role: viewerRole,
    });
  return (
    <FileViewerNotice title={copy.title} description={copy.description}>
      {code === "UNAUTHORIZED" ? (
        <Link
          href={`/auth/signin?callbackUrl=${encodeURIComponent(callbackPath)}`}
          className={cn(PRIMARY, "w-full sm:w-auto")}
        >
          Sign in
        </Link>
      ) : (
        <>
          {code === "STORAGE_UNAVAILABLE" && (
            <a href={callbackPath} className={cn(PRIMARY, "w-full sm:w-auto")}>
              Try again
            </a>
          )}
          {back && (
            <Link href={back.href} className={TEXT_LINK}>
              {back.label}
            </Link>
          )}
        </>
      )}
    </FileViewerNotice>
  );
}

/** Signs on every render, so a reload of the viewer tab never shows an expired link. */
export async function FileViewer({
  access,
  callbackPath,
}: Readonly<{
  access: FileAccessOutcome;
  callbackPath: string;
}>) {
  if (!access.ok) {
    return (
      <FileViewerError
        code={access.code}
        viewerIsUploader={access.viewerIsUploader}
        callbackPath={callbackPath}
        back={wayBack(access.appointmentId, access.viewerIsUploader)}
      />
    );
  }

  const { file } = access;
  const [inline, attachment] = await Promise.all([
    file.previewable
      ? signAuthorizedFile(file, "inline", VIEWER_LINK_TTL_SECONDS)
      : null,
    signAuthorizedFile(file, "attachment", VIEWER_LINK_TTL_SECONDS),
  ]);
  const failed = !attachment.ok
    ? attachment
    : inline && !inline.ok
      ? inline
      : null;
  if (failed && !failed.ok) {
    return (
      <FileViewerError
        code={failed.code}
        viewerIsUploader={file.viewerIsUploader}
        viewerRole={file.viewerRole}
        callbackPath={callbackPath}
        back={wayBack(file.appointmentId, file.viewerIsUploader)}
      />
    );
  }
  if (!attachment.ok) return null;

  const back = wayBack(file.appointmentId, file.viewerIsUploader);
  let preview: ReactNode = (
    <div className="grid h-full min-h-[54vh] place-items-center text-center">
      <div className="max-w-[26em]">
        <FileText aria-hidden className="mx-auto h-10 w-10" />
        <h2 className={cn(H3, "mt-4")}>Open this one on your device</h2>
        <p className="mt-2">
          This file type can’t be shown in the browser. Download it and it opens
          in the app you use for it.
        </p>
      </div>
    </div>
  );
  if (inline?.ok) {
    preview = file.mimeType.startsWith("image/") ? (
      <div className="relative h-[75vh] w-full">
        <Image
          src={inline.signedUrl}
          alt={file.originalName}
          fill
          unoptimized
          className="object-contain"
        />
      </div>
    ) : (
      <iframe
        title={file.originalName}
        src={inline.signedUrl}
        className="h-[75vh] w-full rounded-lg bg-white"
      />
    );
  }

  return (
    <Shell palette={PALETTES.blush}>
      <div className={cn(WRAP, "pb-4 pt-3")}>
        <BackLink href={back.href}>{back.label}</BackLink>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <h1 className="min-w-0 text-xl font-bold leading-snug [overflow-wrap:anywhere] md:text-2xl">
            {file.originalName}
          </h1>
          <a
            href={attachment.signedUrl}
            rel="noopener noreferrer"
            className={cn(OUTLINE, "w-full sm:w-auto")}
          >
            <Download aria-hidden className="h-5 w-5" />
            Download
          </a>
        </div>
        <div className="rounded-2xl border border-zinc-300 bg-zinc-100 p-3 md:p-6">
          {preview}
        </div>
      </div>
    </Shell>
  );
}
