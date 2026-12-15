"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { DigitalProductCategory } from "@prisma/client";

import { UploadRow } from "@/components/uploads/UploadRow";
import {
  useMultipartUpload,
  type StartedUpload,
  type UploadRowModel,
  type UploadVerdict,
} from "@/components/uploads/useMultipartUpload";
import { putFileWithProgress } from "@/lib/documents/direct-upload";
import { errorMessageFromBody } from "@/lib/fetch-helpers";
import {
  allowedExtensionsFor,
  categoryFileRule,
  digitalProductCaps,
  DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES,
  digitalProductAcceptAttr,
  isDigitalProductVideo,
  mimeFitsCategory,
  resolveDigitalProductMime,
} from "@/lib/digital-products/constants";
import { describeRejectReason } from "@/lib/digital-products/reject-reasons";
import {
  cancelUpload,
  checkLocalVideo,
  UploadRejectedError,
} from "@/lib/storage/multipart-client";
import {
  assetCommitResponseSchema,
  assetUploadResponseSchema,
  type AssetUploadResponse,
} from "@/schemas/digital-products";

export const assetPath = (productId: string, rest = "") =>
  `/api/digital-products/${encodeURIComponent(productId)}/assets${rest}`;

/** Where a product file's multipart session routes live. */
const assetUploadPath = (productId: string, assetId: string) =>
  assetPath(productId, `/${encodeURIComponent(assetId)}/upload`);

export type CommitResult = {
  status: "PENDING" | "VERIFIED" | "REJECTED" | "SUPERSEDED";
  reason: string | null;
};

export async function call(
  url: string,
  init: RequestInit = {},
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, {
      ...init,
      headers: init.body ? { "Content-Type": "application/json" } : undefined,
    });
  } catch {
    throw new Error("Network error. Check your connection and try again.");
  }
  const body: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(errorMessageFromBody(body, "Something went wrong"));
  }
  return body;
}

/** Verify an uploaded file; R2 can lag a PUT briefly, so one retry. */
export async function commit(
  productId: string,
  assetId: string,
): Promise<CommitResult> {
  const url = assetPath(productId, `/${encodeURIComponent(assetId)}/commit`);
  try {
    return assetCommitResponseSchema.parse(await call(url, { method: "POST" }))
      .data;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    return assetCommitResponseSchema.parse(await call(url, { method: "POST" }))
      .data;
  }
}

/** The checks the server repeats, run before any byte is sent; a video is also probed. */
async function precheck(
  file: File,
  category: DigitalProductCategory,
): Promise<string> {
  const mimeType = resolveDigitalProductMime(file.name, file.type);
  if (!mimeType) {
    throw new UploadRejectedError(
      `This file type isn't supported. Allowed: ${allowedExtensionsFor(category).join(", ")}.`,
    );
  }
  if (!mimeFitsCategory(mimeType, category)) {
    throw new UploadRejectedError(categoryFileRule(category));
  }
  const caps = digitalProductCaps(category);
  if (file.size === 0 || file.size > caps.fileBytes) {
    throw new UploadRejectedError(
      `Files must be between 1 byte and ${caps.fileLabel}. Export a smaller file, or split it.`,
    );
  }
  if (isDigitalProductVideo(mimeType)) await checkLocalVideo(file);
  return mimeType;
}

/** Reserve the file (a new one, or a new version of `replacing`); a multipart file sends its content fingerprint. */
async function reserve(
  productId: string,
  file: File,
  mimeType: string,
  replacing: string | undefined,
  contentFingerprint?: string,
): Promise<AssetUploadResponse["data"]> {
  return assetUploadResponseSchema.parse(
    await call(
      assetPath(
        productId,
        replacing ? `/${encodeURIComponent(replacing)}/replace` : "/upload-url",
      ),
      {
        method: "POST",
        body: JSON.stringify({
          fileName: file.name,
          mimeType,
          sizeBytes: file.size,
          contentFingerprint,
        }),
      },
    ),
  ).data;
}

const verdictOf = (result: CommitResult): UploadVerdict =>
  result.status === "REJECTED"
    ? {
        status: "rejected",
        message: describeRejectReason(result.reason).message,
      }
    : { status: "done" };

/** How an upload ended, for the batch toast and the queue. */
export type UploadOutcome =
  { kind: "judged"; name: string; result: CommitResult } | { kind: "stopped" };

/**
 * One file's upload row: checked in the browser, then a single PUT (100 MB or
 * less) or resumable parts, and verified by the commit route. With
 * `resume` it picks up a multipart upload left from another visit.
 */
export function ProductUploadItem({
  productId,
  category,
  file,
  replacing,
  resume,
  active,
  onReserved,
  onFinished,
  onDismiss,
}: Readonly<{
  productId: string;
  category: DigitalProductCategory;
  /** A file to upload once `active`; absent when resuming. */
  file?: File;
  replacing?: string;
  /** A PENDING file whose multipart session is still open. */
  resume?: { assetId: string; name: string; sizeBytes: number };
  active: boolean;
  onReserved: (assetId: string) => void;
  onFinished: (outcome: UploadOutcome) => void;
  onDismiss: () => void;
}>) {
  const resumeAssetId = resume?.assetId ?? null;
  const assetIdRef = useRef<string | null>(resumeAssetId);
  const startedRef = useRef(false);
  const [single, setSingle] = useState<UploadRowModel | null>(null);
  const resumeInput = useRef<HTMLInputElement>(null);

  // Latest-value refs, synced before the effect that reads them.
  const onFinishedRef = useRef(onFinished);
  const onReservedRef = useRef(onReserved);
  useEffect(() => {
    onFinishedRef.current = onFinished;
    onReservedRef.current = onReserved;
  }, [onFinished, onReserved]);

  /** The last commit's answer, which the list is given once the upload is done. */
  const lastCommitRef = useRef<CommitResult | null>(null);
  const verifyMultipart = useCallback(async (): Promise<UploadVerdict> => {
    const assetId = assetIdRef.current;
    if (!assetId) return { status: "rejected", message: "Upload it again." };
    const result = await commit(productId, assetId);
    lastCommitRef.current = result;
    if (result.status === "REJECTED") {
      onFinishedRef.current({
        kind: "judged",
        name: file?.name ?? "",
        result,
      });
    }
    return verdictOf(result);
  }, [productId, file]);

  const onMultipartDone = useCallback(() => {
    onFinishedRef.current({
      kind: "judged",
      name: file?.name ?? "",
      result: lastCommitRef.current ?? { status: "VERIFIED", reason: null },
    });
  }, [file]);

  const multipart = useMultipartUpload({
    livePath: resumeAssetId ? assetUploadPath(productId, resumeAssetId) : null,
    verify: verifyMultipart,
    onDone: onMultipartDone,
  });

  const runSingle = useCallback(
    async (picked: File) => {
      const row: UploadRowModel = {
        state: "checking",
        name: picked.name,
        sizeBytes: picked.size,
        uploadedBytes: 0,
        message: null,
        retryable: false,
      };
      setSingle(row);
      const stop = (next: Partial<UploadRowModel>) => {
        setSingle({ ...row, ...next });
        onFinishedRef.current({ kind: "stopped" });
      };
      let reserved: AssetUploadResponse["data"];
      try {
        const mimeType = await precheck(picked, category);
        reserved = await reserve(productId, picked, mimeType, replacing);
      } catch (error) {
        if (error instanceof UploadRejectedError) {
          stop({ state: "rejected", message: error.message });
        } else {
          stop({
            state: "failed",
            message: error instanceof Error ? error.message : null,
            retryable: true,
          });
        }
        return;
      }
      if (reserved.kind !== "single") {
        stop({ state: "failed", message: "Something went wrong. Try again." });
        return;
      }
      assetIdRef.current = reserved.assetId;
      onReservedRef.current(reserved.assetId);
      setSingle({ ...row, state: "uploading" });
      try {
        await putFileWithProgress(
          reserved.uploadUrl,
          picked,
          reserved.headers["Content-Type"] ?? picked.type,
          (percent) =>
            setSingle((prev) =>
              prev
                ? {
                    ...prev,
                    uploadedBytes: Math.round((picked.size * percent) / 100),
                  }
                : prev,
            ),
          reserved.headers,
        );
        setSingle((prev) => (prev ? { ...prev, state: "verifying" } : prev));
        const result = await commit(productId, reserved.assetId);
        const verdict = verdictOf(result);
        setSingle((prev) =>
          prev
            ? verdict.status === "done"
              ? { ...prev, state: "done", message: null }
              : { ...prev, state: "rejected", message: verdict.message }
            : prev,
        );
        onFinishedRef.current({ kind: "judged", name: picked.name, result });
      } catch {
        stop({
          state: "failed",
          message:
            "The upload didn't finish. Remove it and add the file again, or press Verify in the list.",
          retryable: false,
        });
      }
    },
    [category, productId, replacing],
  );

  const runMultipart = useCallback(
    (picked: File) =>
      multipart.start(picked, async (f) => {
        const mimeType = await precheck(f, category);
        return async (contentFingerprint): Promise<StartedUpload> => {
          const reserved = await reserve(
            productId,
            f,
            mimeType,
            replacing,
            contentFingerprint,
          );
          if (reserved.kind !== "multipart") {
            throw new Error("Something went wrong. Try again.");
          }
          assetIdRef.current = reserved.assetId;
          onReservedRef.current(reserved.assetId);
          return {
            path: assetUploadPath(productId, reserved.assetId),
            session: reserved.session,
            joined: false,
          };
        };
      }),
    [category, multipart, productId, replacing],
  );

  useEffect(() => {
    if (!active || !file || startedRef.current) return;
    startedRef.current = true;
    if (file.size > DIGITAL_PRODUCT_MULTIPART_THRESHOLD_BYTES) {
      void runMultipart(file);
    } else {
      void runSingle(file);
    }
  }, [active, file, runMultipart, runSingle]);

  // A multipart row that stops short of a verdict frees the queue for the next file.
  const multipartState = multipart.row?.state;
  useEffect(() => {
    if (
      multipartState === "failed" ||
      multipartState === "resumable" ||
      (multipartState === "rejected" && !assetIdRef.current)
    ) {
      onFinishedRef.current({ kind: "stopped" });
    }
  }, [multipartState]);

  // Until the session is read (or when it cannot be), a resumed file can still be removed.
  const waiting: UploadRowModel | null = file
    ? {
        state: "queued",
        name: file.name,
        sizeBytes: file.size,
        uploadedBytes: 0,
        message: null,
        retryable: false,
      }
    : resume
      ? {
          state: "failed",
          name: resume.name,
          sizeBytes: resume.sizeBytes,
          uploadedBytes: 0,
          message: "This upload didn't finish.",
          retryable: false,
        }
      : null;
  const row = multipart.row ?? single ?? waiting;
  if (!row) return null;

  return (
    <>
      <UploadRow
        row={row}
        onPause={multipart.pause}
        onResume={() =>
          multipart.hasFile
            ? void multipart.resume()
            : resumeInput.current?.click()
        }
        onCancel={() =>
          void multipart.cancel().then((cleared) => {
            // A cancel the server did not confirm keeps the row, to cancel again.
            if (!cleared) return;
            onFinishedRef.current({ kind: "stopped" });
            onDismiss();
          })
        }
        onRetry={() => void multipart.retry()}
        onDismiss={onDismiss}
        onRemove={() => {
          // A multipart file that reserved its asset is cancelled, so its PENDING row and parts go too.
          if (multipart.row && assetIdRef.current) {
            void multipart.cancel().then((cleared) => {
              if (cleared) onDismiss();
            });
            return;
          }
          if (resumeAssetId) {
            void cancelUpload(assetUploadPath(productId, resumeAssetId))
              .catch(() => undefined)
              .then(onDismiss);
            return;
          }
          multipart.remove();
          setSingle(null);
          onDismiss();
        }}
      />
      <input
        ref={resumeInput}
        type="file"
        accept={digitalProductAcceptAttr(category)}
        tabIndex={-1}
        aria-hidden
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files?.[0];
          e.target.value = "";
          if (picked) void multipart.resume(picked);
        }}
      />
    </>
  );
}
