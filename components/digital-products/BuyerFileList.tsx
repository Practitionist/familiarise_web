"use client";

import { useRef, useState, type MouseEvent } from "react";
import Link from "next/link";
import { Download, FileText, FileX, PlayCircle } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { VideoPlayButton } from "@/components/digital-products/VideoPlayButton";
import { formatFileSize } from "@/lib/documents/document-utils";
import { formatRunningTime } from "@/lib/digital-products/constants";
import {
  groupFilesBySection,
  type ProductSectionHeading,
} from "@/lib/digital-products/sections";
import { FileSectionHeading } from "@/components/digital-products/FileSectionHeading";
import type {
  BuyerFile,
  RemovedBuyerFile,
} from "@/lib/digital-products/buyer-files";

const SUPPORT_HREF = "/support";

const downloadHref = (productId: string, assetId: string) =>
  `/api/digital-products/${encodeURIComponent(productId)}/assets/${encodeURIComponent(assetId)}/download`;

const day = (at: Date) =>
  at.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Kolkata",
  });

const contentsEntry = (file: BuyerFile) => ({
  video: file.video !== null,
  durationSeconds: file.video?.durationSeconds ?? null,
});

/** The first access the buyer is asked to confirm: a play to start, or a link to follow. */
type FirstAccess =
  { kind: "play"; play: () => void } | { kind: "download"; href: string };

/**
 * A buyer's files under their sections (Play for a video, Download where
 * allowed), then the ones the seller removed after they bought it. While a paid purchase is still
 * refundable, the first Play or Download asks first, because it ends the window.
 */
export function BuyerFileList({
  productId,
  files,
  removed,
  sections,
  free,
  refundable,
  onAccess,
}: Readonly<{
  productId: string;
  files: BuyerFile[];
  removed: RemovedBuyerFile[];
  /** The product's sections in order; only those holding a file are shown. */
  sections: ProductSectionHeading[];
  /** A ₹0 claim has nothing to refund. */
  free: boolean;
  /** A paid purchase not yet played or downloaded. */
  refundable: boolean;
  /** Told after a play the server granted, or when the buyer follows a download link. */
  onAccess?: (access: "play" | "download") => void;
}>) {
  // "trying": a confirmed first play whose request has not succeeded yet.
  const [refundWindow, setRefundWindow] = useState<"open" | "trying" | "ended">(
    refundable && !free ? "open" : "ended",
  );
  const windowOpen = refundWindow === "open";
  const [asking, setAsking] = useState<FirstAccess | null>(null);
  // The player dialog opens only once this one has closed and released focus.
  const playAfterClose = useRef<(() => void) | null>(null);
  const confirmPlay = windowOpen
    ? (play: () => void) => setAsking({ kind: "play", play })
    : undefined;
  const confirmDownload =
    (href: string) => (event: MouseEvent<HTMLAnchorElement>) => {
      if (!windowOpen) {
        onAccess?.("download");
        return;
      }
      event.preventDefault();
      setAsking({ kind: "download", href });
    };
  const proceed = () => {
    if (asking?.kind === "play") {
      setRefundWindow("trying");
      playAfterClose.current = asking.play;
    } else {
      setRefundWindow("ended");
      onAccess?.("download");
    }
  };
  // Only a successful play request records first use; a failed first play leaves the window open.
  const onPlayResult = (ok: boolean) => {
    setRefundWindow((current) =>
      ok ? "ended" : current === "trying" ? "open" : current,
    );
    if (ok) onAccess?.("play");
  };
  const fileItem = (file: BuyerFile) => (
    <li key={file.id} className="flex items-center gap-3 p-2.5">
      {file.video ? (
        <PlayCircle
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      ) : (
        <FileText
          className="h-4 w-4 shrink-0 text-muted-foreground"
          aria-hidden
        />
      )}
      <div className="min-w-0 flex-1">
        <p className="line-clamp-2 break-words" title={file.name}>
          {file.name}
        </p>
        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
          <span>
            {(file.video && formatRunningTime(file.video.durationSeconds)) ??
              formatFileSize(file.sizeBytes)}
          </span>
          {file.updatedAt && <span>· Updated {day(file.updatedAt)}</span>}
          {file.badge && (
            <StatusBadge
              size="sm"
              tone="info"
              label={file.badge === "new" ? "New" : "Updated"}
            />
          )}
        </p>
      </div>
      {file.video && (
        <VideoPlayButton
          productId={productId}
          assetId={file.id}
          name={file.name}
          durationSeconds={file.video.durationSeconds}
          confirmFirst={confirmPlay}
          onPlayResult={onPlayResult}
          paid={!free}
        />
      )}
      {file.downloadable && (
        <Button
          asChild
          size="sm"
          variant="outline"
          className="shrink-0 px-2.5 sm:px-3"
        >
          <a
            href={downloadHref(productId, file.id)}
            aria-label={`Download ${file.name}`}
            onClick={confirmDownload(downloadHref(productId, file.id))}
          >
            <Download className="h-3.5 w-3.5 sm:mr-1.5" aria-hidden />
            <span className="hidden sm:inline">Download</span>
          </a>
        </Button>
      )}
    </li>
  );
  const groups = groupFilesBySection(sections, files);
  return (
    <div className="space-y-2">
      {windowOpen && (
        <p className="text-xs text-muted-foreground">
          Playing or downloading a file ends your refund window.
        </p>
      )}
      {groups.map((group) => {
        const list = (
          <ul
            key={group.sectionId ?? "unsectioned"}
            className="divide-y rounded-md border text-sm"
          >
            {group.files.map(fileItem)}
          </ul>
        );
        return group.title === null ? (
          list
        ) : (
          <div key={group.sectionId ?? "unsectioned"} className="space-y-1.5">
            <FileSectionHeading
              title={group.title}
              entries={group.files.map(contentsEntry)}
            />
            {list}
          </div>
        );
      })}
      {removed.length > 0 && (
        <div className="space-y-1.5 rounded-md border border-dashed p-2.5 text-sm">
          <ul className="space-y-1">
            {removed.map((file) => (
              <li
                key={file.lineageId}
                className="flex items-start gap-3 text-muted-foreground"
              >
                <FileX className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
                <span className="min-w-0 break-words">
                  <span className="line-through">{file.name}</span>
                  {" · "}Removed by the expert on{" "}
                  {file.removedAt.toLocaleDateString("en-IN", {
                    dateStyle: "medium",
                    timeZone: "Asia/Kolkata",
                  })}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            {free
              ? "Questions about a removed file? "
              : "Needed a removed file? You can ask about a refund through "}
            <Link
              href={SUPPORT_HREF}
              className="font-medium text-foreground underline-offset-4 hover:underline"
            >
              {free ? "Contact support" : "support"}
            </Link>
            .
          </p>
        </div>
      )}
      <AlertDialog
        open={asking !== null}
        onOpenChange={(open) => {
          if (!open) setAsking(null);
        }}
      >
        <AlertDialogContent
          onCloseAutoFocus={(event) => {
            const play = playAfterClose.current;
            if (!play) return;
            playAfterClose.current = null;
            event.preventDefault();
            play();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>End your refund window?</AlertDialogTitle>
            <AlertDialogDescription>
              You can get a refund for this purchase until you first play or
              download a file. Once you do, it can be refunded only if a file is
              faulty. If a file won&apos;t play or download,{" "}
              <Link
                href={SUPPORT_HREF}
                className="font-medium text-foreground underline-offset-4 hover:underline"
              >
                contact support
              </Link>{" "}
              and you can still get a refund.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            {asking?.kind === "download" ? (
              <AlertDialogAction asChild onClick={proceed}>
                <a href={asking.href}>Download</a>
              </AlertDialogAction>
            ) : (
              <AlertDialogAction onClick={proceed}>Play</AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
