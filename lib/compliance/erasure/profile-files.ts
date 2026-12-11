import type { Prisma } from "@prisma/client";

import type { Db, PrismaLike, Tx } from "@/lib/prisma";
import { sessionDocumentParties } from "@/lib/documents/session-document-parties";
import { reportSentryError } from "@/lib/observability/report";
import { NO_LEARNER_ENTITLED } from "@/lib/plans/material-access";
import { planMaterialFolder } from "@/lib/plans/material-folder";
import { UPLOAD_STAGING_BUCKET } from "@/lib/storage/bucket-policies";
import { profileFolder } from "@/lib/storage/profile-folders";
import { storagePathFromPublicUrl } from "@/lib/storage/public-object-url";
import { stagedFolder } from "@/lib/storage/upload-staging";
import { isId } from "@/schemas/common/id";
import { adminStorage, removeObjects } from "@/lib/supabase-storage-core";
import type { PlanType } from "@/lib/supabase";

/**
 * Erasure of the files a user's profile names: avatar and display image,
 * consultant cover and intro video, certificate files, verification documents,
 * and the materials of plans that leave with the user, with any staged upload
 * for the same folders. Every key carries its owner's id, so the after-commit
 * purge lists the owner's folders and needs no column the scrub has already nulled.
 */

const PROFILE_IMAGES = "profile-images";
const PROFILE_MEDIA = "profile-media";
const DOCUMENTS = "documents";
type FileBucket =
  typeof PROFILE_IMAGES | typeof PROFILE_MEDIA | typeof DOCUMENTS;
type PurgeBucket = FileBucket | typeof UPLOAD_STAGING_BUCKET;
/**
 * Staging first: once the owner's staged folders are empty an in-flight commit
 * has no source to copy, and a copy made before that is in the public listings.
 */
const PURGE_BUCKETS: readonly PurgeBucket[] = [
  UPLOAD_STAGING_BUCKET,
  PROFILE_IMAGES,
  PROFILE_MEDIA,
  DOCUMENTS,
];

/** Object paths the scrub collected before nulling or deleting what named them, by bucket. */
export type ErasedProfileFiles = Record<FileBucket, string[]>;

const PLAN_TYPES: readonly PlanType[] = [
  "consultation",
  "subscription",
  "webinar",
  "class",
];
const LIST_PAGE = 1000;
const BUCKET_MISSING = /bucket not found/i;
/** Keys per storage remove call. */
const REMOVE_CHUNK = 500;
const LIVE_COLLABORATION: Prisma.CollaboratorWhereInput = {
  status: { in: ["PENDING", "ACCEPTED"] },
};

/**
 * The user's personal plans that no learner can still read materials on:
 * never an organisation's plan, never one with a co-host or an open
 * invitation, never one with a booking `learnerMaterialWhere` would admit.
 */
async function departingPlanIds(
  db: Pick<
    PrismaLike,
    "consultationPlan" | "mentorshipPlan" | "webinarPlan" | "classPlan"
  >,
  userId: string,
): Promise<Record<PlanType, string[]>> {
  // A material tagged with an organisation keeps its whole plan, folder included.
  const personal = {
    expertProfile: { userId },
    organizationId: null,
    materials: { none: { organizationId: { not: null } } },
  };
  const select = { id: true } as const;
  const [consultation, subscription, webinar, klass] = await Promise.all([
    db.consultationPlan.findMany({
      where: { ...personal, ...NO_LEARNER_ENTITLED.consultation },
      select,
    }),
    db.mentorshipPlan.findMany({
      where: { ...personal, ...NO_LEARNER_ENTITLED.subscription },
      select,
    }),
    db.webinarPlan.findMany({
      where: {
        ...personal,
        ...NO_LEARNER_ENTITLED.webinar,
        collaborators: { none: LIVE_COLLABORATION },
      },
      select,
    }),
    db.classPlan.findMany({
      where: {
        ...personal,
        ...NO_LEARNER_ENTITLED.class,
        collaborators: { none: LIVE_COLLABORATION },
      },
      select,
    }),
  ]);
  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
  return {
    consultation: ids(consultation),
    subscription: ids(subscription),
    webinar: ids(webinar),
    class: ids(klass),
  };
}

function departingMaterialsWhere(
  plans: Record<PlanType, string[]>,
): Prisma.PlanMaterialWhereInput {
  return {
    organizationId: null,
    OR: [
      { consultationPlanId: { in: plans.consultation } },
      { mentorshipPlanId: { in: plans.subscription } },
      { webinarPlanId: { in: plans.webinar } },
      { classPlanId: { in: plans.class } },
    ],
  };
}

/** The object a stored public URL names inside `folder`, as a list; empty for an external URL or any other object. */
function ownedObject(
  bucket: FileBucket,
  folder: string,
  stored: string | null | undefined,
): string[] {
  if (!stored) return [];
  const path = storagePathFromPublicUrl(
    process.env.NEXT_PUBLIC_SUPABASE_URL ?? "",
    bucket,
    stored,
  );
  return path?.startsWith(`${folder}/`) ? [path] : [];
}

/**
 * In the scrub transaction: collect the object paths, then null the cover,
 * intro video and certificate file columns and delete the verification
 * document and departing material rows. The caller nulls `User.image` and
 * `profileDisplayImage`, read before the transaction and passed in.
 */
export async function scrubProfileFilesTx(
  tx: Tx,
  userId: string,
  images: { image: string | null; profileDisplayImage: string | null },
): Promise<ErasedProfileFiles> {
  const profile = await tx.expertProfile.findUnique({
    where: { userId },
    select: { id: true, coverImagePath: true, videoIntroPath: true },
  });
  if (profile) {
    await tx.expertProfile.updateMany({
      where: { id: profile.id },
      data: {
        coverImagePath: null,
        videoIntroPath: null,
        videoIntroDurationSeconds: null,
      },
    });
  }

  const certificates = await tx.certification.findMany({
    where: { userId, fileStoragePath: { not: null } },
    select: { fileStoragePath: true },
  });
  if (certificates.length > 0) {
    await tx.certification.updateMany({
      where: { userId, fileStoragePath: { not: null } },
      data: {
        fileStoragePath: null,
        fileOriginalName: null,
        fileMimeType: null,
        fileSize: null,
      },
    });
  }

  const verificationDocuments = await tx.profileVerificationDocument.findMany({
    where: {
      OR: [
        { uploadedByUserId: userId },
        { verification: { expertProfile: { userId } } },
      ],
    },
    select: { id: true, storagePath: true },
  });
  if (verificationDocuments.length > 0) {
    await tx.profileVerificationDocument.deleteMany({
      where: { id: { in: verificationDocuments.map((d) => d.id) } },
    });
  }

  const materialsWhere = departingMaterialsWhere(
    await departingPlanIds(tx, userId),
  );
  const materials = await tx.planMaterial.findMany({
    where: materialsWhere,
    select: { id: true, storagePath: true },
  });
  if (materials.length > 0) {
    await tx.planMaterial.deleteMany({
      where: { id: { in: materials.map((m) => m.id) } },
    });
  }

  return {
    [PROFILE_IMAGES]: [
      ...ownedObject(
        PROFILE_IMAGES,
        profileFolder("avatars", userId),
        images.image,
      ),
      ...ownedObject(
        PROFILE_IMAGES,
        profileFolder("display", userId),
        images.profileDisplayImage,
      ),
    ],
    [PROFILE_MEDIA]: profile
      ? [
          ...ownedObject(
            PROFILE_MEDIA,
            profileFolder("covers", profile.id),
            profile.coverImagePath,
          ),
          ...ownedObject(
            PROFILE_MEDIA,
            profileFolder("intro", profile.id),
            profile.videoIntroPath,
          ),
        ]
      : [],
    [DOCUMENTS]: [
      ...certificates.flatMap((c) =>
        c.fileStoragePath ? [c.fileStoragePath] : [],
      ),
      ...verificationDocuments.map((d) => d.storagePath),
      ...materials.map((m) => m.storagePath),
    ],
  };
}

/**
 * Every object in `folder`, and with `nested` every object one sub-folder down;
 * certificate files are minted in a folder per certification, every other key flat.
 */
async function listFolder(
  bucket: PurgeBucket,
  folder: string,
  nested = false,
): Promise<string[]> {
  const paths: string[] = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const { data, error } = await adminStorage()
      .from(bucket)
      .list(folder, { limit: LIST_PAGE, offset });
    // A bucket is created on its first upload, so a missing one holds no object.
    if (error && BUCKET_MISSING.test(error.message)) return paths;
    if (error) throw error;
    const page = data ?? [];
    // A sub-folder lists with a null id and is not an object.
    for (const item of page) {
      if (item.id) paths.push(`${folder}/${item.name}`);
      else if (nested)
        paths.push(...(await listFolder(bucket, `${folder}/${item.name}`)));
    }
    if (page.length < LIST_PAGE) return paths;
  }
}

/** The sub-folder names directly in `folder`. */
async function listSubfolders(
  bucket: PurgeBucket,
  folder: string,
): Promise<string[]> {
  const names: string[] = [];
  for (let offset = 0; ; offset += LIST_PAGE) {
    const { data, error } = await adminStorage()
      .from(bucket)
      .list(folder, { limit: LIST_PAGE, offset });
    if (error && BUCKET_MISSING.test(error.message)) return names;
    if (error) throw error;
    const page = data ?? [];
    for (const item of page) if (!item.id) names.push(item.name);
    if (page.length < LIST_PAGE) return names;
  }
}

/**
 * Staged session documents the erasure covers: the whole booking where the user is the learner,
 * their own folder where they are the expert. Read from the staging bucket, which holds a day of uploads.
 */
async function stagedSessionFolders(db: Db, userId: string): Promise<string[]> {
  // The bucket outlives the database, so a folder may name a booking no uuid column can hold.
  const staged = (
    await listSubfolders(
      UPLOAD_STAGING_BUCKET,
      stagedFolder(DOCUMENTS, "appointments"),
    )
  ).filter(isId);
  if (staged.length === 0) return [];
  const { asLearner, asExpert } = sessionDocumentParties(userId);
  const booked = (party: Prisma.AppointmentWhereInput) =>
    db.appointment.findMany({
      where: { AND: [{ id: { in: staged } }, party] },
      select: { id: true },
    });
  const learned = await booked(asLearner);
  const profile = await db.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const hosted = profile ? await booked(asExpert) : [];
  return [
    ...learned.map(({ id }) => `appointments/${id}`),
    ...hosted.map(({ id }) => `appointments/${id}/consultant-${profile?.id}`),
  ].map((folder) => stagedFolder(DOCUMENTS, folder));
}

/** Delete-then-list rounds per folder before the folder is left for the next retry. */
const EMPTY_FOLDER_PASSES = 3;

/**
 * Deletes everything under `folder` until a fresh listing finds nothing. Offset
 * pages shift while objects go, so only a listing that comes back empty proves it.
 */
async function emptyFolder(
  bucket: PurgeBucket,
  folder: string,
  nested: boolean,
): Promise<boolean> {
  for (let pass = 0; pass < EMPTY_FOLDER_PASSES; pass++) {
    const keys = await listFolder(bucket, folder, nested);
    if (keys.length === 0) return true;
    for (let i = 0; i < keys.length; i += REMOVE_CHUNK) {
      if (!(await removeObjects(bucket, keys.slice(i, i + REMOVE_CHUNK)))) {
        return false;
      }
    }
  }
  return (await listFolder(bucket, folder, nested)).length === 0;
}

const certificateFolder = (userId: string) => `certifications/${userId}`;

/** The owner's folders in each bucket, from the ids that name them, and the staged copy of every one. */
async function erasedFolders(
  db: Db,
  userId: string,
): Promise<Record<PurgeBucket, string[]>> {
  const profile = await db.expertProfile.findUnique({
    where: { userId },
    select: { id: true },
  });
  const plans = await departingPlanIds(db, userId);
  const planFolders = PLAN_TYPES.flatMap((type) =>
    plans[type].map((id) => planMaterialFolder(type, id)),
  );
  const images = [
    profileFolder("avatars", userId),
    profileFolder("display", userId),
  ];
  const media = profile
    ? [profileFolder("covers", profile.id), profileFolder("intro", profile.id)]
    : [];
  const documents = [
    certificateFolder(userId),
    `verification/${userId}`,
    ...planFolders,
  ];
  return {
    [PROFILE_IMAGES]: images,
    [PROFILE_MEDIA]: media,
    [UPLOAD_STAGING_BUCKET]: [
      ...images.map((folder) => stagedFolder(PROFILE_IMAGES, folder)),
      ...media.map((folder) => stagedFolder(PROFILE_MEDIA, folder)),
      ...documents.map((folder) => stagedFolder(DOCUMENTS, folder)),
    ],
    [DOCUMENTS]: documents,
  };
}

/**
 * After commit, and again on every erasure retry: deletes the collected paths
 * and empties the owner's folders through `removeObjects`; a folder counts as
 * deleted only once a fresh listing finds it empty. Every bucket is purged even
 * when an earlier one failed; answers one failure line per bucket that did not
 * confirm and reports once per run.
 */
export async function purgeProfileFiles(
  db: Db,
  userId: string,
  collected?: ErasedProfileFiles,
): Promise<string[]> {
  const failures: string[] = [];
  const errors: unknown[] = [];
  let folders: Record<PurgeBucket, string[]>;
  try {
    folders = await erasedFolders(db, userId);
  } catch (error) {
    errors.push(error);
    folders = {
      [PROFILE_IMAGES]: [],
      [PROFILE_MEDIA]: [],
      [DOCUMENTS]: [],
      [UPLOAD_STAGING_BUCKET]: [],
    };
    failures.push("profile_files: folders not resolved — re-run required");
  }
  let stagingListed = true;
  try {
    folders[UPLOAD_STAGING_BUCKET].push(
      ...(await stagedSessionFolders(db, userId)),
    );
  } catch (error) {
    errors.push(error);
    stagingListed = false;
  }
  for (const bucket of PURGE_BUCKETS) {
    const keys = [
      ...new Set(
        bucket === UPLOAD_STAGING_BUCKET ? [] : (collected?.[bucket] ?? []),
      ),
    ];
    let removed = true;
    for (let i = 0; i < keys.length; i += REMOVE_CHUNK) {
      if (!(await removeObjects(bucket, keys.slice(i, i + REMOVE_CHUNK)))) {
        removed = false;
      }
    }
    let emptied = bucket !== UPLOAD_STAGING_BUCKET || stagingListed;
    for (const folder of folders[bucket]) {
      const nested =
        (bucket === DOCUMENTS && folder === certificateFolder(userId)) ||
        (bucket === UPLOAD_STAGING_BUCKET &&
          (folder === stagedFolder(DOCUMENTS, certificateFolder(userId)) ||
            folder.startsWith(`${stagedFolder(DOCUMENTS, "appointments")}/`)));
      try {
        if (!(await emptyFolder(bucket, folder, nested))) emptied = false;
      } catch (error) {
        errors.push(error);
        emptied = false;
      }
    }
    if (!emptied || !removed) {
      failures.push(
        `profile_files:${bucket}: objects not confirmed deleted — re-run required`,
      );
    }
  }
  if (failures.length > 0) {
    reportSentryError(
      errors[0] ?? new Error("Profile files not confirmed deleted on erasure"),
      {
        subsystem: "compliance",
        op: "scrubUser.purgeProfileFiles",
        extra: { userId, failures },
      },
    );
  }
  return failures;
}

/**
 * The erasure retry for an already-scrubbed user: repeats the database step
 * in its own transaction (a no-op once done), then purges by the owner's
 * folders, so a retry never depends on a column the first pass nulled.
 */
export async function retryProfileFiles(
  db: Db,
  userId: string,
  images: { image: string | null; profileDisplayImage: string | null },
): Promise<string[]> {
  let collected: ErasedProfileFiles | undefined;
  try {
    collected = await db.$transaction(async (tx) => {
      await tx.user.updateMany({
        where: {
          id: userId,
          OR: [
            { image: { not: null } },
            { profileDisplayImage: { not: null } },
          ],
        },
        data: { image: null, profileDisplayImage: null },
      });
      return scrubProfileFilesTx(tx, userId, images);
    });
  } catch (error) {
    reportSentryError(error, {
      subsystem: "compliance",
      op: "scrubUser.retryProfileFiles",
      extra: { userId },
    });
    return ["profile_files: database step not completed — re-run required"];
  }
  return purgeProfileFiles(db, userId, collected);
}
