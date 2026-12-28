"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowUp,
  Download,
  FileText,
  PlayCircle,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { DigitalProductCategory } from "@prisma/client";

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
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { VideoPlayButton } from "@/components/digital-products/VideoPlayButton";
import { UploadDropzone } from "@/components/uploads/UploadDropzone";
import { useToast } from "@/hooks/use-toast";
import { formatFileSize } from "@/lib/documents/document-utils";
import {
  allowedExtensionsFor,
  digitalProductAcceptAttr,
  digitalProductCaps,
  formatRunningTime,
  isDigitalProductVideo,
} from "@/lib/digital-products/constants";
import { describeRejectReason } from "@/lib/digital-products/reject-reasons";
import type { Tone } from "@/lib/ui/tone";
import type { MoveAssetSectionBody } from "@/schemas/digital-products";
import type { OwnedProductAsset, OwnedProductSection } from "./load-offering";
import {
  assetPath,
  call,
  commit,
  ProductUploadItem,
  type CommitResult,
  type UploadOutcome,
} from "./ProductUploadItem";

/** One file the creator picked, waiting for or going through its upload. */
interface QueuedUpload {
  key: string;
  file: File;
  replacing?: string;
  /** The PENDING asset its reservation created, hidden from the file list meanwhile. */
  assetId?: string;
  /** False once it stopped (verdict, failure, pause or a browser-side rejection). */
  running: boolean;
}

/** A PENDING file whose multipart upload is still open: it resumes instead of verifying. */
const resumable = (asset: OwnedProductAsset) =>
  asset.status === "PENDING" &&
  (asset.multipartUpload?.status === "OPEN" ||
    asset.multipartUpload?.status === "ASSEMBLED");

/** What the dropzone says a category takes: types, then the caps. */
function dropzoneHint(category: DigitalProductCategory): string {
  const caps = digitalProductCaps(category);
  const types =
    category === "VIDEO"
      ? "MP4 (H.264 video, AAC audio)"
      : allowedExtensionsFor(category).join(", ");
  return `${types} · up to ${caps.fileLabel} each, ${caps.totalLabel} and ${caps.files} files in all`;
}

export const FILE_STATUS_CHIP: Record<
  OwnedProductAsset["status"],
  { label: string; tone: Tone }
> = {
  PENDING: { label: "Not verified", tone: "caution" },
  VERIFIED: { label: "Verified", tone: "success" },
  REJECTED: { label: "Rejected", tone: "critical" },
  SUPERSEDED: { label: "Replaced", tone: "neutral" },
};

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "Asia/Kolkata",
  });

/** A file's history in words: when it was added, or when it was last replaced. */
function historyText(asset: OwnedProductAsset): string | null {
  if (!asset.verifiedAt) return null;
  return `${asset.version > 1 ? "Updated" : "Added"} ${day(asset.verifiedAt)}`;
}

/** One toast for a batch: the reason for a single rejection, otherwise a count that points to the list. */
export function verdictToast(names: string[], results: CommitResult[]) {
  const rejected = results
    .map((r, i) => ({ ...r, name: names[i] }))
    .filter((r) => r.status === "REJECTED");
  const verified = results.filter((r) => r.status === "VERIFIED").length;
  if (rejected.length === 0) {
    return { title: verified === 1 ? "File verified" : "Files verified" };
  }
  if (results.length === 1) {
    return {
      title: `${rejected[0].name} was rejected`,
      description: describeRejectReason(rejected[0].reason).message,
      variant: "destructive" as const,
    };
  }
  return {
    title: `${rejected.length} ${rejected.length === 1 ? "file was" : "files were"} rejected`,
    description: `${verified > 0 ? `${verified} verified. ` : ""}See Rejected uploads in Files for why.`,
    variant: "destructive" as const,
  };
}

/** What removing a file costs: who loses it, and the published product's one-file floor. */
function removeImpact(
  asset: OwnedProductAsset | null,
  buyerCount: number,
  isPublished: boolean,
): string {
  const loss =
    asset?.status === "VERIFIED" && buyerCount > 0
      ? `${buyerCount} ${buyerCount === 1 ? "buyer" : "buyers"} will lose access to this file. They'll see it listed as removed by you.`
      : "Buyers will no longer see this file.";
  return isPublished
    ? `${loss} A published product keeps at least one file.`
    : loss;
}

/** The friendly sentence, with the code and its detail kept small for support. */
function RejectReason({ stored }: Readonly<{ stored: string | null }>) {
  const { message, code, detail } = describeRejectReason(stored);
  return (
    <div className="space-y-0.5 text-xs">
      <p className="text-destructive">{message}</p>
      {code && (
        <p className="break-all font-mono text-[11px] text-muted-foreground">
          {detail ? `${code} · ${detail}` : code}
        </p>
      )}
    </div>
  );
}

/**
 * Upload, verify, replace, reorder and remove a digital product's files.
 * Uploads run one at a time through the upload kit's rows; rows come from the
 * owner's product read, and every change refetches it.
 */
export function ProductFilesManager({
  productId,
  category,
  allowVideoDownload,
  isPublished,
  buyerCount,
  assets,
  sections,
  onChanged,
}: Readonly<{
  productId: string;
  category: DigitalProductCategory;
  /** A VIDEO product's buyers may download its files as well as play them. */
  allowVideoDownload: boolean;
  isPublished: boolean;
  /** Buyers holding access now; they lose a removed file. */
  buyerCount: number;
  assets: OwnedProductAsset[];
  /** The product's sections in order; a file's row picks one of them or none. */
  sections: OwnedProductSection[];
  onChanged: () => Promise<unknown>;
}>) {
  const { toast } = useToast();
  const replaceInput = useRef<HTMLInputElement>(null);
  const [replacing, setReplacing] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueuedUpload[]>([]);
  const batch = useRef<{ names: string[]; results: CommitResult[] }>({
    names: [],
    results: [],
  });
  const [deleting, setDeleting] = useState<OwnedProductAsset | null>(null);
  const caps = digitalProductCaps(category);

  const ownedByQueue = new Set(queue.flatMap((q) => q.assetId ?? []));
  // Only PENDING and VERIFIED files hold an order slot and count toward the caps.
  const rows = assets
    .filter((a) => a.status === "PENDING" || a.status === "VERIFIED")
    .filter((a) => !ownedByQueue.has(a.id) && !resumable(a))
    .sort((a, b) => a.order - b.order);
  const resuming = assets.filter(
    (a) => resumable(a) && !ownedByQueue.has(a.id),
  );
  const liveCount = assets.filter(
    (a) => a.status === "PENDING" || a.status === "VERIFIED",
  ).length;
  const rejected = assets.filter((a) => a.status === "REJECTED");
  const accept = digitalProductAcceptAttr(category);
  const activeKey = queue.find((q) => q.running)?.key ?? null;
  const uploading = activeKey !== null;

  const fail = (error: unknown) => {
    toast({
      title: "Couldn't update the files",
      description: error instanceof Error ? error.message : "Please try again.",
      variant: "destructive",
    });
    void onChanged();
  };
  const reportVerdicts = (names: string[], results: CommitResult[]) =>
    toast(verdictToast(names, results));

  // One toast per batch, once its last upload has a verdict or stopped.
  useEffect(() => {
    if (uploading || batch.current.results.length === 0) return;
    const { names, results } = batch.current;
    batch.current = { names: [], results: [] };
    toast(verdictToast(names, results));
  }, [uploading, toast]);

  const enqueue = (files: File[], replacingId?: string) => {
    if (!replacingId && liveCount + files.length > caps.files) {
      fail(
        new Error(
          `A product holds at most ${caps.files} files; this one has ${liveCount}.`,
        ),
      );
      return;
    }
    setQueue((prev) => [
      ...prev,
      ...files.map((file, i) => ({
        key: `${Date.now()}-${i}-${file.name}`,
        file,
        running: true,
        ...(replacingId ? { replacing: replacingId } : {}),
      })),
    ]);
  };

  const patchQueued = useCallback(
    (key: string, next: Partial<QueuedUpload>) =>
      setQueue((prev) =>
        prev.map((q) => (q.key === key ? { ...q, ...next } : q)),
      ),
    [],
  );

  const finished = useCallback(
    (key: string, outcome: UploadOutcome) => {
      if (outcome.kind === "judged") {
        batch.current.names.push(outcome.name);
        batch.current.results.push(outcome.result);
        // Its verdict now shows in the list, or under Rejected uploads.
        setQueue((prev) => prev.filter((q) => q.key !== key));
      } else {
        patchQueued(key, { running: false });
      }
      setReplacing(null);
      void onChanged();
    },
    [onChanged, patchQueued],
  );

  const verify = useMutation({
    mutationFn: async (asset: OwnedProductAsset) => ({
      names: [asset.originalName],
      results: [await commit(productId, asset.id)],
    }),
    onSuccess: ({ names, results }) => {
      reportVerdicts(names, results);
      void onChanged();
    },
    onError: fail,
  });
  const reorder = useMutation({
    mutationFn: (assetIds: string[]) =>
      call(assetPath(productId, "/reorder"), {
        method: "POST",
        body: JSON.stringify({ assetIds }),
      }),
    onSuccess: () => void onChanged(),
    onError: fail,
  });
  const remove = useMutation({
    mutationFn: (assetId: string) =>
      call(assetPath(productId, `/${encodeURIComponent(assetId)}`), {
        method: "DELETE",
      }),
    onSuccess: () => {
      toast({ title: "File removed" });
      void onChanged();
    },
    onError: fail,
  });
  const moveToSection = useMutation({
    mutationFn: ({
      assetId,
      body,
    }: {
      assetId: string;
      body: MoveAssetSectionBody;
    }) =>
      call(assetPath(productId, `/${encodeURIComponent(assetId)}/section`), {
        method: "PUT",
        body: JSON.stringify(body),
      }),
    // Pending through the read-back, so the select never shows the old section as editable.
    onSuccess: () => onChanged(),
    onError: fail,
  });
  const download = useMutation({
    mutationFn: (allow: boolean) =>
      call(`/api/digital-products/${encodeURIComponent(productId)}`, {
        method: "PATCH",
        body: JSON.stringify({ allowVideoDownload: allow }),
      }),
    onSuccess: () => void onChanged(),
    onError: fail,
  });

  const busy =
    uploading ||
    verify.isPending ||
    reorder.isPending ||
    remove.isPending ||
    moveToSection.isPending;
  const move = (index: number, delta: -1 | 1) => {
    const ids = rows.map((a) => a.id);
    const target = index + delta;
    if (target < 0 || target >= ids.length) return;
    [ids[index], ids[target]] = [ids[target]!, ids[index]!];
    reorder.mutate(ids);
  };

  return (
    <div className="space-y-3">
      {category === "VIDEO" && (
        <div className="flex items-start justify-between gap-3 rounded-md border p-3">
          <div className="space-y-0.5">
            <Label htmlFor="allow-video-download" className="text-sm">
              Allow buyers to download the video files
            </Label>
            <p className="text-xs text-muted-foreground">
              Without it, buyers can only watch the videos in the app.
            </p>
          </div>
          <Switch
            id="allow-video-download"
            checked={allowVideoDownload}
            disabled={download.isPending}
            onCheckedChange={(checked) => download.mutate(checked)}
          />
        </div>
      )}

      <UploadDropzone
        label={uploading ? "Uploading…" : "Add files"}
        hint={dropzoneHint(category)}
        accept={accept}
        multiple
        disabled={busy}
        onFiles={(files) => enqueue(files)}
      />
      <p className="text-xs text-muted-foreground">
        Each file is checked before buyers can{" "}
        {category === "VIDEO" ? "watch" : "download"} it.
      </p>
      <input
        ref={replaceInput}
        type="file"
        accept={accept}
        className="sr-only"
        aria-label="Choose a replacement file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file && replacing) enqueue([file], replacing);
        }}
      />

      {(queue.length > 0 || resuming.length > 0) && (
        <div className="space-y-2">
          {resuming.map((asset) => (
            <ProductUploadItem
              key={asset.id}
              productId={productId}
              category={category}
              resume={{
                assetId: asset.id,
                name: asset.originalName,
                sizeBytes: asset.sizeBytes,
              }}
              active={false}
              onReserved={() => undefined}
              onFinished={() => void onChanged()}
              onDismiss={() => void onChanged()}
            />
          ))}
          {queue.map((item) => (
            <ProductUploadItem
              key={item.key}
              productId={productId}
              category={category}
              file={item.file}
              replacing={item.replacing}
              active={item.key === activeKey}
              onReserved={(assetId) => patchQueued(item.key, { assetId })}
              onFinished={(outcome) => finished(item.key, outcome)}
              onDismiss={() => {
                setQueue((prev) => prev.filter((q) => q.key !== item.key));
                void onChanged();
              }}
            />
          ))}
        </div>
      )}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No files yet. Add at least one file before publishing.
        </p>
      ) : (
        <ul className="divide-y rounded-md border">
          {rows.map((asset, index) => {
            const checking = asset.status === "PENDING" && verify.isPending;
            const chip = checking
              ? { label: "Checking…", tone: "info" as const }
              : FILE_STATUS_CHIP[asset.status];
            const history = historyText(asset);
            const video = isDigitalProductVideo(asset.mimeType);
            const length = formatRunningTime(asset.durationSeconds);
            return (
              <li key={asset.id} className="flex items-start gap-3 p-3 text-sm">
                {video ? (
                  <PlayCircle
                    className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                ) : (
                  <FileText
                    className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                    aria-hidden
                  />
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <p
                    className="line-clamp-2 break-words font-medium"
                    title={asset.originalName}
                  >
                    {asset.originalName}
                  </p>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <StatusBadge label={chip.label} tone={chip.tone} />
                    <span>{formatFileSize(asset.sizeBytes)}</span>
                    {length && <span>{length}</span>}
                    {history && <span>{history}</span>}
                  </div>
                  {asset.displayName !== asset.originalName && (
                    <p className="text-xs text-muted-foreground">
                      Buyers see it as {asset.displayName}
                    </p>
                  )}
                  {sections.length > 0 && (
                    <select
                      aria-label={`Section of ${asset.originalName}`}
                      className="max-w-full rounded-md border border-input bg-background px-2 py-1 text-xs"
                      value={asset.sectionId ?? ""}
                      disabled={busy}
                      onChange={(e) =>
                        moveToSection.mutate({
                          assetId: asset.id,
                          body: { sectionId: e.target.value || null },
                        })
                      }
                    >
                      <option value="">No section</option>
                      {sections.map((section) => (
                        <option key={section.id} value={section.id}>
                          {section.title}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-0.5">
                  {asset.status === "VERIFIED" && video && (
                    <VideoPlayButton
                      productId={productId}
                      assetId={asset.id}
                      name={asset.displayName}
                      durationSeconds={asset.durationSeconds}
                    />
                  )}
                  {asset.status === "VERIFIED" &&
                    (!video || allowVideoDownload) && (
                      <Button
                        asChild
                        size="sm"
                        variant="ghost"
                        className="h-7 w-7 p-0"
                      >
                        <a
                          href={assetPath(
                            productId,
                            `/${encodeURIComponent(asset.id)}/download`,
                          )}
                          aria-label={`Download ${asset.originalName}`}
                        >
                          <Download className="h-3.5 w-3.5" aria-hidden />
                        </a>
                      </Button>
                    )}
                  {asset.status === "PENDING" && !checking && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2"
                      disabled={busy}
                      onClick={() => verify.mutate(asset)}
                    >
                      Verify
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 p-0"
                    aria-label={`Move ${asset.originalName} up`}
                    disabled={busy || index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUp className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 p-0"
                    aria-label={`Move ${asset.originalName} down`}
                    disabled={busy || index === rows.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDown className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                  {asset.status === "VERIFIED" && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="h-7 w-7 p-0"
                      aria-label={`Replace ${asset.originalName}`}
                      disabled={busy}
                      onClick={() => {
                        setReplacing(asset.id);
                        replaceInput.current?.click();
                      }}
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${replacing === asset.id && uploading ? "animate-spin" : ""}`}
                        aria-hidden
                      />
                    </Button>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="h-7 w-7 p-0 text-destructive"
                    aria-label={`Remove ${asset.originalName}`}
                    disabled={busy}
                    onClick={() => setDeleting(asset)}
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {rejected.length > 0 && (
        <section aria-labelledby="rejected-files" className="space-y-2">
          <h3 id="rejected-files" className="text-sm font-medium">
            Rejected uploads
          </h3>
          <p className="text-xs text-muted-foreground">
            Buyers never see these and they don&apos;t count toward the file
            limit. Fix the file and upload it again.
          </p>
          <ul className="divide-y rounded-md border border-destructive/30">
            {rejected.map((asset) => (
              <li key={asset.id} className="flex items-start gap-3 p-3 text-sm">
                <FileText
                  className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground"
                  aria-hidden
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <p
                    className="line-clamp-2 break-words font-medium"
                    title={asset.originalName}
                  >
                    {asset.originalName}
                  </p>
                  {asset.version > 1 && (
                    <p className="text-xs text-muted-foreground">
                      Replacement for {asset.displayName}
                    </p>
                  )}
                  <RejectReason stored={asset.rejectReason} />
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 shrink-0 px-2"
                  aria-label={`Dismiss ${asset.originalName}`}
                  disabled={busy}
                  onClick={() => remove.mutate(asset.id)}
                >
                  Dismiss
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {deleting?.originalName}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {removeImpact(deleting, buyerCount, isPublished)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (deleting) remove.mutate(deleting.id);
                setDeleting(null);
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
