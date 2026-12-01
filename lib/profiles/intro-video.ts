import "server-only";

import prisma from "@/lib/prisma";
import {
  isUnerasedUser,
  lockUnerasedUserTx,
} from "@/lib/compliance/erasure/live-owner";
import { purgeExpertSurfaces } from "@/lib/data/public-cache";
import { reportSentryMessage } from "@/lib/observability/report";
import { probeMp4, type Mp4Probe } from "@/lib/storage/mp4-probe";
import { profileFolder } from "@/lib/storage/profile-folders";
import {
  publicObjectUrl,
  storagePathFromPublicUrl,
} from "@/lib/storage/public-object-url";
import {
  discardStaged,
  isGrantKey,
  isKeyOfGrant,
  settlePublishedWrite,
  signStagedUpload,
  withStagedClaim,
  type PublishedCopy,
  type StagedClaim,
} from "@/lib/storage/upload-staging";
import {
  deleteAsset,
  generateStorageFileName,
} from "@/lib/supabase-storage-core";
import {
  INTRO_VIDEO_CONTENT_TYPE,
  INTRO_VIDEO_MAX_BYTES,
  judgeIntroVideo,
  type IntroVideoError,
  type IntroVideoUploadUrlRequest,
} from "./intro-video-contract";

/**
 * A consultant's intro video: the browser PUTs an MP4 to the private staging
 * bucket at `profile-media/<path>`; the commit probes a private claim copy of
 * the staged object by ranged reads, copies a passing claim to a fresh key in `profile-media`, swaps
 * `videoIntroPath` by compare-and-swap, and deletes the staged and previous
 * objects only after a won write.
 */

const BUCKET = "profile-media";
/** The probe's whole budget; the edge times a request out near 26 s. */
const PROBE_TIMEOUT_MS = 15_000;

/** The caller's own profile; every path is derived from it, never from the client. */
export interface IntroVideoOwner {
  consultantProfileId: string;
  userId: string;
}

type Refusal = { ok: false } & Pick<
  IntroVideoError,
  "code" | "reason" | "codec"
>;

function folderOf(owner: IntroVideoOwner): string {
  return profileFolder("intro", owner.consultantProfileId);
}

function supabaseUrl(): string {
  return process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
}

/** A grant key this module minted for the owner; a published key or anything else is refused. */
function isOwnGrant(owner: IntroVideoOwner, path: string): boolean {
  return isGrantKey(folderOf(owner), path) && path.endsWith(".mp4");
}

/** The object a stored URL names inside the owner's folder; null for anything else. */
function ownedPathOf(
  owner: IntroVideoOwner,
  stored: string | null,
): string | null {
  if (!stored) return null;
  const path = storagePathFromPublicUrl(supabaseUrl(), BUCKET, stored);
  return path?.startsWith(`${folderOf(owner)}/`) ? path : null;
}

async function readCurrent(owner: IntroVideoOwner) {
  return prisma.consultantProfile.findFirst({
    where: { id: owner.consultantProfileId, userId: owner.userId },
    select: { videoIntroPath: true, videoIntroDurationSeconds: true },
  });
}

/** Mints a signed upload URL into staging; `path` is the key the video is published at. */
export async function createIntroVideoUpload(
  owner: IntroVideoOwner,
  file: IntroVideoUploadUrlRequest,
): Promise<
  { ok: true; path: string; signedUrl: string; token: string } | Refusal
> {
  if (file.mimeType !== INTRO_VIDEO_CONTENT_TYPE) {
    return { ok: false, code: "VIDEO_TYPE_UNSUPPORTED" };
  }
  if (file.sizeBytes > INTRO_VIDEO_MAX_BYTES) {
    return { ok: false, code: "VIDEO_TOO_LARGE" };
  }
  const path = `${folderOf(owner)}/${generateStorageFileName(INTRO_VIDEO_CONTENT_TYPE)}`;
  const signed = await signStagedUpload(BUCKET, path, "createIntroVideoUpload");
  if (!signed) return { ok: false, code: "STORAGE_UNAVAILABLE" };
  return { ok: true, path, ...signed };
}

class RangeReadError extends Error {}

/** The owner was erased while the commit was in flight. */
class OwnerErasedError extends Error {}

/**
 * Probes the claim through a 60-second signed link, one ranged GET per
 * probe read. A response that is not the requested range is never read in full.
 */
async function probeClaimedVideo(
  claim: StagedClaim,
  size: number,
): Promise<Mp4Probe> {
  const signedUrl = await claim.signRead(60);
  if (!signedUrl) throw new RangeReadError("No signed link");
  const signal = AbortSignal.timeout(PROBE_TIMEOUT_MS);
  return probeMp4({
    size,
    read: async (start, endInclusive) => {
      const wanted = endInclusive - start + 1;
      const res = await fetch(signedUrl, {
        headers: { Range: `bytes=${start}-${endInclusive}` },
        signal,
      });
      const length = Number(res.headers.get("content-length") ?? Number.NaN);
      const whole = res.status === 200 && length <= wanted;
      if (res.status !== 206 && !whole) {
        await res.body?.cancel().catch(() => undefined);
        throw new RangeReadError(`Range read answered ${res.status}`);
      }
      return new Uint8Array(await res.arrayBuffer()).slice(0, wanted);
    },
  });
}

/**
 * Commits a staged intro video: a grant key minted for this owner, at most
 * 50 MB, H.264 with AAC or no audio, at most 120 s, checked on a private claim
 * copy. A refused staged object is deleted; a commit whose write does not win
 * deletes only the copy it made, and a write of unknown outcome keeps it.
 * A replay of the grant the column holds answers that video and purges again,
 * since the attempt that wrote it may have stopped before its purge.
 */
export async function commitIntroVideo(
  owner: IntroVideoOwner,
  path: string,
): Promise<{ ok: true; url: string; durationSeconds: number } | Refusal> {
  if (!isOwnGrant(owner, path)) {
    return { ok: false, code: "VIDEO_PATH_INVALID" };
  }

  const replayOf = (
    row: Awaited<ReturnType<typeof readCurrent>>,
  ): { ok: true; url: string; durationSeconds: number } | null =>
    row?.videoIntroPath &&
    isKeyOfGrant(ownedPathOf(owner, row.videoIntroPath), path)
      ? {
          ok: true,
          url: row.videoIntroPath,
          durationSeconds: row.videoIntroDurationSeconds ?? 0,
        }
      : null;
  // Erasure purges the intro folder; an erased owner gets no replay answer and keeps no staged object.
  if (!(await isUnerasedUser(owner.userId))) {
    await discardStaged(BUCKET, path);
    return { ok: false, code: "NOT_FOUND" };
  }
  const current = await readCurrent(owner);
  if (!current) return { ok: false, code: "NOT_FOUND" };
  const replay = replayOf(current);
  if (replay) {
    purgeExpertSurfaces(owner.consultantProfileId);
    return replay;
  }
  const previous = current.videoIntroPath;

  const published = await withStagedClaim(
    BUCKET,
    path,
    "commitIntroVideo",
    async (
      claim,
    ): Promise<{ copy: PublishedCopy; durationSeconds: number } | Refusal> => {
      const stored = await claim.readHead();
      if (!stored.ok) {
        // A missing object proves nothing is there to delete; a timeout keeps it for a retry.
        return {
          ok: false,
          code:
            stored.code === "STORAGE_MISSING"
              ? "VIDEO_NOT_UPLOADED"
              : "STORAGE_UNAVAILABLE",
        };
      }
      const { size } = stored;
      if (size <= 0) {
        await discardStaged(BUCKET, path);
        return { ok: false, code: "VIDEO_NOT_UPLOADED" };
      }
      if (size > INTRO_VIDEO_MAX_BYTES) {
        await discardStaged(BUCKET, path);
        return { ok: false, code: "VIDEO_TOO_LARGE" };
      }

      let probe: Mp4Probe;
      try {
        probe = await probeClaimedVideo(claim, size);
      } catch {
        // A failed read proves nothing about the file; keep it for a retried commit.
        return { ok: false, code: "STORAGE_UNAVAILABLE" };
      }
      const refusal = judgeIntroVideo(probe, size);
      if (refusal || !probe.ok) {
        await discardStaged(BUCKET, path);
        return { ok: false, ...(refusal ?? { code: "VIDEO_UNPLAYABLE" }) };
      }
      // A failed copy keeps the staged object so a retry can publish it.
      const copy = await claim.publish();
      if (!copy) return { ok: false, code: "STORAGE_UNAVAILABLE" };
      return { copy, durationSeconds: Math.round(probe.durationSeconds) };
    },
  );
  if (!("copy" in published)) return published;
  const { copy, durationSeconds } = published;
  const url = publicObjectUrl(supabaseUrl(), BUCKET, copy.key);

  // The swap holds the owner's share lock: an erased owner is refused inside the transaction, so
  // its copy and staged object go; a lost swap deletes only the copy; an unknown outcome keeps both.
  let count: number;
  try {
    ({ count } = await settlePublishedWrite(
      copy,
      [OwnerErasedError],
      () =>
        prisma.$transaction(async (tx) => {
          if (!(await lockUnerasedUserTx(tx, owner.userId))) {
            throw new OwnerErasedError();
          }
          return tx.consultantProfile.updateMany({
            where: {
              id: owner.consultantProfileId,
              userId: owner.userId,
              videoIntroPath: previous,
              user: { erasedAt: null },
            },
            data: {
              videoIntroPath: url,
              videoIntroDurationSeconds: durationSeconds,
              videoIntroUrl: null,
            },
          });
        }),
      (result) => (result.count === 1 ? "written" : "lost"),
    ));
  } catch (error) {
    if (error instanceof OwnerErasedError)
      return { ok: false, code: "NOT_FOUND" };
    throw error;
  }
  if (count !== 1) {
    const replayed = replayOf(await readCurrent(owner));
    if (!replayed) return { ok: false, code: "VIDEO_CHANGED" };
    purgeExpertSurfaces(owner.consultantProfileId);
    return replayed;
  }
  purgeExpertSurfaces(owner.consultantProfileId);

  const previousPath = ownedPathOf(owner, previous);
  if (previousPath && !(await deleteAsset(BUCKET, previousPath))) {
    reportSentryMessage("Previous intro video was not removed", {
      subsystem: "storage",
      op: "commitIntroVideo",
      level: "warning",
      extra: { bucket: BUCKET, path: previousPath },
    });
  }
  return { ok: true, url, durationSeconds };
}

/**
 * Clears the intro video's columns by compare-and-swap, then deletes the object.
 * VIDEO_CHANGED: the column moved and nothing was deleted; a failed delete is reported and left to the sweep.
 * An already empty column still purges, since a removal may have stopped before its purge.
 */
export async function removeIntroVideo(
  owner: IntroVideoOwner,
): Promise<{ ok: true; removed: boolean } | Refusal> {
  const current = await readCurrent(owner);
  if (!current) return { ok: false, code: "NOT_FOUND" };
  if (!current.videoIntroPath) {
    purgeExpertSurfaces(owner.consultantProfileId);
    return { ok: true, removed: false };
  }
  const { count } = await prisma.consultantProfile.updateMany({
    where: {
      id: owner.consultantProfileId,
      userId: owner.userId,
      videoIntroPath: current.videoIntroPath,
    },
    data: { videoIntroPath: null, videoIntroDurationSeconds: null },
  });
  if (count !== 1) return { ok: false, code: "VIDEO_CHANGED" };
  const path = ownedPathOf(owner, current.videoIntroPath);
  if (path && !(await deleteAsset(BUCKET, path))) {
    reportSentryMessage("Removed intro video was not deleted", {
      subsystem: "storage",
      op: "removeIntroVideo",
      level: "warning",
      extra: { bucket: BUCKET, path },
    });
  }
  purgeExpertSurfaces(owner.consultantProfileId);
  return { ok: true, removed: true };
}
