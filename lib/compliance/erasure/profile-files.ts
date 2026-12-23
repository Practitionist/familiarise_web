import type { Prisma } from "@prisma/client";

import type { Db, PrismaLike, Tx } from "@/lib/prisma";
import { sessionDocumentParties } from "@/lib/documents/session-document-parties";
import { reportSentryError } from "@/lib/observability/report";
import { NO_LEARNER_ENTITLED } from "@/lib/plans/material-access";
import { planMaterialFolder } from "@/lib/plans/material-folder";
import { blogSubmissionFolder } from "@/lib/blog-submissions/folder";
import {
  BLOG_SUBMISSIONS_BUCKET,
  UPLOAD_STAGING_BUCKET,
} from "@/lib/storage/bucket-policies";
import {
  coverFolder,
  type PlanImageType,
} from "@/lib/storage/image-upload-policy";
import { profileFolder } from "@/lib/storage/profile-folders";
import { storagePathFromPublicUrl } from "@/lib/storage/public-object-url";
import { stagedFolder } from "@/lib/storage/upload-staging";
import { adminStorage, removeObjects } from "@/lib/supabase-storage-core";
import type { PlanType } from "@/lib/supabase";
import { personalPlanOf } from "./personal-plans";

/**
 * Erasure of the files a user's profile names: avatar and display image,
 * consultant cover and intro video, certificate files, verification documents, blog submissions,
 * the covers of their own plans and products, the materials of plans that leave
 * with the user and the files of their 1:1 bookings, with any staged upload for
 * the same folders. Every key carries its
 * owner's or booking's id, so the after-commit purge lists those folders and needs
 * no column the scrub has already nulled.
 */

const PROFILE_IMAGES = "profile-images";
const PROFILE_MEDIA = "profile-media";
const DOCUMENTS = "documents";
type FileBucket =
  | typeof PROFILE_IMAGES
  | typeof PROFILE_MEDIA
  | typeof DOCUMENTS
  | typeof BLOG_SUBMISSIONS_BUCKET;
const PLAN_IMAGES = "plan-images";
type PurgeBucket =
  FileBucket | typeof PLAN_IMAGES | typeof UPLOAD_STAGING_BUCKET;
/**
 * Staging first: once the owner's staged folders are empty an in-flight commit
 * has no source to copy, and a copy made before that is in the public listings.
 */
const PURGE_BUCKETS: readonly PurgeBucket[] = [
  UPLOAD_STAGING_BUCKET,
  PROFILE_IMAGES,
  PROFILE_MEDIA,
  PLAN_IMAGES,
  DOCUMENTS,
  BLOG_SUBMISSIONS_BUCKET,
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
  const personal = personalPlanOf(userId);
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
 * In the scrub transaction: collect the object paths, then null the cover and
 * intro video columns and delete the certification, verification document, blog
 * submission and departing material rows. The caller nulls `User.image` and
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
  await tx.certification.deleteMany({ where: { userId } });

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

  // The submission's words are theirs alone; a published article is a file in the repository.
  const blogFiles = await tx.blogSubmissionFile.findMany({
    where: { uploadedByUserId: userId },
    select: { storagePath: true },
  });
  await tx.blogSubmissionFile.deleteMany({
    where: { uploadedByUserId: userId },
  });
  await tx.blogSubmission.deleteMany({ where: { expertProfile: { userId } } });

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
    [BLOG_SUBMISSIONS_BUCKET]: blogFiles.map((f) => f.storagePath),
  };
}

/** Every object under `folder`, sub-folders included. */
async function listFolder(
  bucket: PurgeBucket,
  folder: string,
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
      else paths.push(...(await listFolder(bucket, `${folder}/${item.name}`)));
    }
    if (page.length < LIST_PAGE) return paths;
  }
}

/**
 * The session-document folders the erasure covers: the whole booking where the user is the learner,
 * their own folder where they are the expert. Named from the bookings, so a page of the bucket's
 * folders can hide none, and listed whole, so a copy no row names is found.
 */
async function sessionDocumentFolders(
  db: Db,
  userId: string,
  expertProfileId: string | null,
): Promise<string[]> {
  const { asLearner, asExpert } = sessionDocumentParties(userId);
  const booked = (where: Prisma.AppointmentWhereInput) =>
    db.appointment.findMany({ where, select: { id: true } });
  const learned = await booked(asLearner);
  const hosted = expertProfileId ? await booked(asExpert) : [];
  return [
    ...learned.map(({ id }) => `appointments/${id}`),
    ...hosted.map(
      ({ id }) => `appointments/${id}/consultant-${expertProfileId}`,
    ),
  ];
}

/**
 * Takes the cover off every personal plan and product of the user, sold or not, and answers the
 * folders those covers are in. Run on each pass, so a cover set meanwhile is taken off too.
 */
async function takeDownCovers(db: Db, userId: string): Promise<string[]> {
  const args = {
    where: personalPlanOf(userId),
    data: { imageUrl: null },
    select: { id: true },
  } as const;
  const [webinars, classes, consultations, mentorships, products] =
    await Promise.all([
      db.webinarPlan.updateManyAndReturn(args),
      db.classPlan.updateManyAndReturn(args),
      db.consultationPlan.updateManyAndReturn(args),
      db.mentorshipPlan.updateManyAndReturn(args),
      db.digitalProduct.updateManyAndReturn({
        where: { expertProfile: { userId }, organizationId: null },
        data: { coverImagePath: null },
        select: { id: true },
      }),
    ]);
  const folders = (planType: PlanImageType, rows: { id: string }[]) =>
    rows.map(({ id }) => coverFolder(planType, id));
  return [
    ...folders("webinar-plans", webinars),
    ...folders("class-plans", classes),
    ...folders("consultation-plans", consultations),
    ...folders("subscription-plans", mentorships),
    ...folders("digital-products", products),
  ];
}

/** Delete-then-list rounds per folder before the folder is left for the next retry. */
const EMPTY_FOLDER_PASSES = 3;
/** Folders emptied at once. */
const FOLDER_CONCURRENCY = 10;

/**
 * Deletes everything under `folder` until a fresh listing finds nothing. Offset
 * pages shift while objects go, so only a listing that comes back empty proves it.
 */
async function emptyFolder(
  bucket: PurgeBucket,
  folder: string,
): Promise<boolean> {
  for (let pass = 0; pass < EMPTY_FOLDER_PASSES; pass++) {
    const keys = await listFolder(bucket, folder);
    if (keys.length === 0) return true;
    for (let i = 0; i < keys.length; i += REMOVE_CHUNK) {
      if (!(await removeObjects(bucket, keys.slice(i, i + REMOVE_CHUNK)))) {
        return false;
      }
    }
  }
  return (await listFolder(bucket, folder)).length === 0;
}

/**
 * The owner's folders in each bucket, from the ids that name them, and the staged copy of every one;
 * takes the owner's covers down, so no page names a file about to go.
 */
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
  const covers = await takeDownCovers(db, userId);
  const articles = [blogSubmissionFolder(userId)];
  const documents = [
    `certifications/${userId}`,
    `verification/${userId}`,
    ...planFolders,
    ...(await sessionDocumentFolders(db, userId, profile?.id ?? null)),
  ];
  return {
    [PROFILE_IMAGES]: images,
    [PROFILE_MEDIA]: media,
    [PLAN_IMAGES]: covers,
    [UPLOAD_STAGING_BUCKET]: [
      ...images.map((folder) => stagedFolder(PROFILE_IMAGES, folder)),
      ...media.map((folder) => stagedFolder(PROFILE_MEDIA, folder)),
      ...covers.map((folder) => stagedFolder(PLAN_IMAGES, folder)),
      ...documents.map((folder) => stagedFolder(DOCUMENTS, folder)),
      ...articles.map((folder) =>
        stagedFolder(BLOG_SUBMISSIONS_BUCKET, folder),
      ),
    ],
    [DOCUMENTS]: documents,
    [BLOG_SUBMISSIONS_BUCKET]: articles,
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
  collected: Partial<Record<PurgeBucket, string[]>> = {},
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
      [PLAN_IMAGES]: [],
      [DOCUMENTS]: [],
      [BLOG_SUBMISSIONS_BUCKET]: [],
      [UPLOAD_STAGING_BUCKET]: [],
    };
    failures.push("profile_files: folders not resolved — re-run required");
  }
  for (const bucket of PURGE_BUCKETS) {
    const keys = [...new Set(collected[bucket] ?? [])];
    let removed = true;
    for (let i = 0; i < keys.length; i += REMOVE_CHUNK) {
      if (!(await removeObjects(bucket, keys.slice(i, i + REMOVE_CHUNK)))) {
        removed = false;
      }
    }
    let emptied = true;
    for (let i = 0; i < folders[bucket].length; i += FOLDER_CONCURRENCY) {
      const settled = await Promise.allSettled(
        folders[bucket]
          .slice(i, i + FOLDER_CONCURRENCY)
          .map((folder) => emptyFolder(bucket, folder)),
      );
      for (const result of settled) {
        if (result.status === "rejected") errors.push(result.reason);
        if (result.status === "rejected" || !result.value) emptied = false;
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
