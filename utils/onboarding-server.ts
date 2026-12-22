import "server-only";
import {
  mergeAdjacentCustomRows,
  mergeAdjacentWeeklyRows,
} from "@/utils/scheduling-engine/mergeAdjacentWeeklyRows";
import * as Sentry from "@sentry/nextjs";
import { Prisma } from "@prisma/client";
import { OnboardingPath, ScheduleType } from "@prisma/client";
import prisma, { type Tx } from "@/lib/prisma";
import {
  resolveWeeklyTimezone,
  resolveWeeklyUtcOffsetMinutes,
  weeklyLocalColumnsForSave,
} from "@/lib/scheduling/weeklyUtcOffset";
import type { StagedTrigger } from "@/lib/novu";
import { attemptBellsAfterResponse } from "@/lib/verification/notify-admins";
import { submitVerificationRequest as submitVerificationRequestCore } from "@/lib/verification/submit-request";
import { recomputeProfileCompletion } from "@/lib/profiles/profile-completion";
import { refuseBackofficePersona } from "@/lib/profiles/backoffice-persona";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import { deleteRemovedCertificateFiles } from "@/lib/profiles/certificate-file";
import {
  assertCustomWindows,
  assertWeeklyWindows,
  AvailabilityContractError,
  weeklyZoneRefusal,
} from "@/lib/scheduling/availability-contract";
import type { ConsentProvenance } from "@/lib/newsletter/consent-link";
import type { OnboardingData, ConsultantProfileCreateData } from "./onboarding";
import type { VerificationDocumentRefSchema } from "./onboarding";
import type { z } from "zod";
import {
  canAddConsultantIdentity,
  OnboardingRefusedError,
  refusalFromIssues,
  refusalResult,
  buildUserUpdateData,
  buildConsultantScalarData,
  buildConsulteeScalarData,
  validateProfessionalBackground,
  shouldSubmitVerification,
  isPersistableVerificationDoc,
} from "./onboarding-shared";
import {
  claimOnboardingCompletion,
  recordOnboardingConsent,
} from "./onboarding-completion";

// A contract refusal names its window; the wizard needs the field too.
function toRefusal(error: unknown, field: "weeklySlots" | "customSlots") {
  if (error instanceof AvailabilityContractError) {
    return new OnboardingRefusedError(
      error.code,
      error.message,
      field,
      error.index,
    );
  }
  return error;
}

// ============================================================================
// TYPES
// ============================================================================

/**
 * Shape of a verification document as received from the onboarding form.
 *
 * Derived from the schema rather than hand-written, so it cannot drift from what
 * the write boundary actually accepts (#1869). `id` is required by the schema,
 * which is why the cast to `VerificationDocumentInput[]` at the link site is no
 * longer needed to narrow away `undefined`.
 */
type VerificationDocumentInput = z.infer<typeof VerificationDocumentRefSchema>;

/** Verification-related fields extracted from the onboarding body */
interface VerificationBody {
  verificationLinkedinUrl?: string;
  verificationNotes?: string;
  verificationDocuments?: VerificationDocumentInput[];
}

// ============================================================================
// HELPERS
// ============================================================================

async function assertUserExists(id: string) {
  const user = await prisma.user.findUnique({
    where: { id },
    select: { id: true },
  });
  if (!user)
    throw new OnboardingRefusedError("USER_NOT_FOUND", "User not found");
}

/** A P2002 on `User.phone`, routed to the phone field. */
function phoneTakenRefusal(error: unknown): OnboardingRefusedError | null {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== "P2002"
  ) {
    return null;
  }
  const target = error.meta?.target;
  const fields = Array.isArray(target) ? target.map(String) : [String(target)];
  if (!fields.some((f) => f.includes("phone"))) return null;
  return new OnboardingRefusedError(
    "PHONE_TAKEN",
    "This phone number is already linked to another account.",
    "phone",
  );
}

// ============================================================================
// PROFILE UPSERT FUNCTIONS
// ============================================================================

async function upsertConsultantProfile(
  userId: string,
  profileData: ConsultantProfileCreateData,
  tx: Tx,
  timezone?: string,
) {
  const scalarData = buildConsultantScalarData(profileData);
  const domainId = profileData.domain.connect.id;

  // Validate domain/subdomain/tag consistency
  const tagIds = profileData.tags?.connect?.map((t) => t.id) ?? [];
  const subDomainIds =
    profileData.subDomains?.connect?.map((sd) => sd.id) ?? [];

  if (tagIds.length > 0) {
    const validTags = await tx.expertiseTag.count({
      where: { id: { in: tagIds }, domainId },
    });
    if (validTags !== tagIds.length) {
      throw new OnboardingRefusedError(
        "INVALID_SELECTION",
        "One or more selected skills do not belong to the chosen field of expertise",
        "tags",
      );
    }
  }

  if (subDomainIds.length > 0) {
    const validSubDomains = await tx.expertiseSubDomain.count({
      where: { id: { in: subDomainIds }, domainId },
    });
    if (validSubDomains !== subDomainIds.length) {
      throw new OnboardingRefusedError(
        "INVALID_SELECTION",
        "One or more selected specialties do not belong to the chosen field of expertise",
        "subDomains",
      );
    }
  }

  const expertProfile = await tx.expertProfile.upsert({
    where: { userId },
    create: {
      userId,
      domainId,
      subDomains: profileData.subDomains?.connect
        ? { connect: profileData.subDomains.connect }
        : undefined,
      tags: profileData.tags?.connect
        ? { connect: profileData.tags.connect }
        : undefined,
      ...scalarData,
    },
    update: {
      domain: { connect: { id: domainId } },
      subDomains: profileData.subDomains?.connect
        ? { set: profileData.subDomains.connect }
        : { set: [] },
      tags: profileData.tags?.connect
        ? { set: profileData.tags.connect }
        : { set: [] },
      ...scalarData,
    },
  });

  await syncAvailabilitySlots(
    expertProfile.id,
    scalarData.scheduleType,
    profileData,
    tx,
    timezone,
  );

  return { expertProfileId: expertProfile.id };
}

async function syncAvailabilitySlots(
  consultantProfileId: string,
  scheduleType: ScheduleType,
  profileData: ConsultantProfileCreateData,
  tx: Tx,
  timezone?: string,
) {
  // #1326 — this path stored 0 for a consultant with no onboarding timezone,
  // so their whole published week projected as if they lived in UTC. One
  // resolver now answers for every write path, and a conflicting caller value
  // throws into the failed transaction rather than being written.
  const utcOffsetMinutes = resolveWeeklyUtcOffsetMinutes({
    profileTimezone: timezone,
  });
  const rowTimezone = resolveWeeklyTimezone(timezone);
  if (scheduleType === ScheduleType.WEEKLY) {
    await tx.availabilityWindowCustom.deleteMany({
      where: { expertProfileId: consultantProfileId },
    });
    await tx.availabilityWindowWeekly.deleteMany({
      where: { expertProfileId: consultantProfileId },
    });

    // The contract refuses an empty set: a CONSULTANT with scheduleType WEEKLY
    // and no windows is unbookable and no guard would ever notice (the wizard
    // enforced "at least one" client-side only).
    const zoneRefusal = weeklyZoneRefusal(rowTimezone);
    if (zoneRefusal) {
      throw toRefusal(
        new AvailabilityContractError(zoneRefusal),
        "weeklySlots",
      );
    }
    // The local columns are derived first: the contract's overlap check and
    // the #1320 merge both compare them.
    const weeklySlotsToCreate = (
      profileData.availabilityWindowsWeekly?.create ?? []
    ).map((slot) => ({
      ...slot,
      utcOffsetMinutes,
      ...weeklyLocalColumnsForSave(slot, rowTimezone),
    }));
    try {
      assertWeeklyWindows(weeklySlotsToCreate);
    } catch (error) {
      throw toRefusal(error, "weeklySlots");
    }
    await tx.availabilityWindowWeekly.createMany({
      data: mergeAdjacentWeeklyRows(weeklySlotsToCreate).map((slot) => ({
        startDay: slot.startDay,
        startTimeUtc: slot.startTimeUtc,
        endDay: slot.endDay,
        endTimeUtc: slot.endTimeUtc,
        expertProfileId: consultantProfileId,
        utcOffsetMinutes,
        timezone: slot.timezone,
        localStartMinutes: slot.localStartMinutes,
        localEndMinutes: slot.localEndMinutes,
        localStartDay: slot.localStartDay,
        localEndDay: slot.localEndDay,
      })),
    });
  } else if (scheduleType === ScheduleType.CUSTOM) {
    await tx.availabilityWindowWeekly.deleteMany({
      where: { expertProfileId: consultantProfileId },
    });
    await tx.availabilityWindowCustom.deleteMany({
      where: { expertProfileId: consultantProfileId },
    });

    const customSlotsToCreate =
      profileData.availabilityWindowsCustom?.create ?? [];
    try {
      assertCustomWindows(customSlotsToCreate);
    } catch (error) {
      throw toRefusal(error, "customSlots");
    }
    // #1320 — merge AFTER the per-slot 12-hour cap above, so a chain of
    // adjacent entries still has each entry checked on its own.
    await tx.availabilityWindowCustom.createMany({
      data: mergeAdjacentCustomRows(
        customSlotsToCreate.map((slot) => ({
          startsAt: new Date(slot.startsAt),
          endsAt: new Date(slot.endsAt),
          expertProfileId: consultantProfileId,
        })),
      ),
    });
  }
}

async function upsertConsulteeProfile(
  userId: string,
  profileData: Parameters<typeof buildConsulteeScalarData>[0],
  tx: Tx,
) {
  const scalarData = buildConsulteeScalarData(profileData);
  const profile = await tx.learnerProfile.upsert({
    where: { userId },
    create: { userId, ...scalarData },
    update: scalarData,
  });
  return { learnerProfileId: profile.id };
}

/**
 * Add the expert persona to an onboarded account that is not a back-office
 * account. Same validation, profile upsert, availability contract,
 * professional background and verification path as first-time onboarding;
 * the role is never written, and the other profiles are untouched.
 */
export async function addConsultantIdentity(
  userId: string,
  body: unknown,
  provenance: ConsentProvenance,
): Promise<OnboardingResult> {
  const { validateOnboardingData } = await import("./onboarding");
  try {
    const validationResult = validateOnboardingData(body);
    if (!validationResult.success) {
      return refusalResult(
        refusalFromIssues(validationResult.issues, validationResult.error),
        validationResult.error,
      );
    }
    const validatedBody = validationResult.data;
    if (validatedBody.path !== OnboardingPath.EXPERT) {
      return {
        success: false,
        error: "Only an expert profile can be added to an existing account.",
      };
    }

    const current = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        role: true,
        onboardingCompleted: true,
        timezone: true,
        expertProfile: { select: { id: true } },
        learnerProfile: { select: { id: true } },
      },
      relationLoadStrategy: "join",
    });
    if (!current) {
      throw new OnboardingRefusedError("USER_NOT_FOUND", "User not found");
    }
    if (
      !canAddConsultantIdentity({
        role: current.role,
        onboardingCompleted: current.onboardingCompleted,
        expertProfileId: current.expertProfile?.id ?? null,
        learnerProfileId: current.learnerProfile?.id ?? null,
      })
    ) {
      return {
        success: false,
        error:
          "Your account cannot add an expert profile: finish onboarding first, or you already have one.",
      };
    }

    let removedCertificateFiles: string[] = [];
    const updatedUser = await prisma.$transaction(
      async (tx) => {
        // The user-row lock serialises two tabs adding at once; the loser then
        // sees the winner's committed profile and is refused.
        if (!(await lockUnerasedUserTx(tx, userId, "write"))) {
          throw new OnboardingRefusedError("USER_NOT_FOUND", "User not found");
        }
        const already = await tx.expertProfile.findUnique({
          where: { userId },
          select: { id: true },
        });
        if (already) {
          throw new OnboardingRefusedError(
            "IDENTITY_ALREADY_ADDED",
            "An expert profile was just added to this account elsewhere. Reload to continue.",
          );
        }
        const profileFkData = await upsertProfileByPath(
          userId,
          validatedBody,
          tx,
        );
        ({ removedCertificateFiles } = await persistProfessionalBackground(
          userId,
          profileFkData.expertProfileId,
          body as Record<string, unknown>,
          tx,
        ));
        if (profileFkData.expertProfileId) {
          await recomputeProfileCompletion(tx, profileFkData.expertProfileId);
        }
        await recordOnboardingConsent(tx, userId, validatedBody, provenance);
        await tx.user.update({
          where: { id: userId },
          data: {
            ...(current.timezone ? {} : { timezone: validatedBody.timezone }),
            ...(validatedBody.linkedinUrl
              ? { linkedinUrl: validatedBody.linkedinUrl }
              : {}),
          },
        });
        return tx.user.findUniqueOrThrow({
          where: { id: userId },
          include: onboardingUserInclude,
        });
      },
      { maxWait: 15000, timeout: 45000 },
    );
    await deleteRemovedCertificateFiles(removedCertificateFiles);

    const verification = await maybeSubmitConsultantVerification(
      userId,
      updatedUser,
      body,
    );
    return {
      success: true,
      user: onboardingResultUser(updatedUser),
      verificationWarning: verification?.warning,
      verificationDeferred: verification?.deferred,
    };
  } catch (error: unknown) {
    reportUnexpected(error, "add-identity");
    return refusalResult(
      phoneTakenRefusal(error) ?? error,
      "An unknown error occurred while adding the expert profile.",
    );
  }
}

/** Creates the chosen path's profile; a STAFF or ADMIN account is refused first. */
async function upsertProfileByPath(
  userId: string,
  validatedBody: OnboardingData,
  tx: Tx,
): Promise<{
  expertProfileId?: string;
  learnerProfileId?: string;
}> {
  await refuseBackofficePersona(tx, userId);
  switch (validatedBody.path) {
    case OnboardingPath.EXPERT:
      return upsertConsultantProfile(
        userId,
        validatedBody.expertProfile.create,
        tx,
        validatedBody.timezone,
      );
    case OnboardingPath.LEARNER:
      return upsertConsulteeProfile(
        userId,
        validatedBody.learnerProfile.create,
        tx,
      );
    default: {
      const _exhaustiveCheck: never = validatedBody;
      throw new Error(
        `Invalid onboarding path: ${String((_exhaustiveCheck as { path: string }).path)}`,
      );
    }
  }
}

// ============================================================================
// PROFESSIONAL BACKGROUND PERSISTENCE (validated via Zod)
// ============================================================================

export async function persistProfessionalBackground(
  userId: string,
  consultantProfileId: string | undefined,
  body: Record<string, unknown>,
  tx: Tx,
): Promise<{ removedCertificateFiles: string[] }> {
  const {
    workExperiences,
    educationHistory,
    certificationsList,
    achievements,
  } = validateProfessionalBackground(body);

  // For each section: null means "field absent from payload" (skip),
  // empty array means "user cleared all entries" (delete old rows).
  if (workExperiences !== null) {
    await tx.workExperience.deleteMany({ where: { userId } });
    if (workExperiences.length > 0) {
      await tx.workExperience.createMany({
        data: workExperiences.map((we) => ({
          userId,
          company: we.company,
          companyDomain: we.companyDomain || null,
          title: we.title,
          location: we.location || null,
          startDate: new Date(we.startDate),
          endDate: we.endDate ? new Date(we.endDate) : null,
          isCurrent: we.isCurrent ?? false,
          description: we.description || null,
        })),
      });
    }
  }

  if (educationHistory !== null) {
    await tx.education.deleteMany({ where: { userId } });
    if (educationHistory.length > 0) {
      await tx.education.createMany({
        data: educationHistory.map((edu) => ({
          userId,
          institution: edu.institution,
          institutionDomain: edu.institutionDomain || null,
          degree: edu.degree,
          fieldOfStudy: edu.fieldOfStudy || null,
          startYear: edu.startYear || null,
          endYear: edu.endYear || null,
          grade: edu.grade || null,
          activities: edu.activities || null,
          description: edu.description || null,
        })),
      });
    }
  }

  const removedCertificateFiles =
    certificationsList === null
      ? []
      : await replaceCertifications(userId, certificationsList, tx);

  if (consultantProfileId && achievements !== null) {
    await tx.achievement.deleteMany({
      where: { expertProfileId: consultantProfileId },
    });
    if (achievements.length > 0) {
      await tx.achievement.createMany({
        data: achievements.map((ach) => ({
          expertProfileId: consultantProfileId,
          title: ach.title,
          description: ach.description || null,
          url: ach.url || null,
          imageUrl: ach.imageUrl || null,
          achievementType: ach.achievementType || "OTHER",
        })),
      });
    }
  }
  return { removedCertificateFiles };
}

/**
 * Certifications keep their row, and so their file, while the list still names
 * their id; the rest are deleted. Returns the deleted rows' file paths, which
 * the caller removes from storage after the transaction commits.
 */
async function replaceCertifications(
  userId: string,
  list: NonNullable<
    ReturnType<typeof validateProfessionalBackground>["certificationsList"]
  >,
  tx: Tx,
): Promise<string[]> {
  const existing = await tx.certification.findMany({
    where: { userId },
    select: { id: true, fileStoragePath: true },
  });
  const existingIds = new Set(existing.map((row) => row.id));
  const kept = new Set<string>();
  const updates: Array<{ id: string; cert: (typeof list)[number] }> = [];
  const creates: Array<(typeof list)[number]> = [];
  for (const cert of list) {
    if (cert.id && existingIds.has(cert.id) && !kept.has(cert.id)) {
      kept.add(cert.id);
      updates.push({ id: cert.id, cert });
    } else {
      creates.push(cert);
    }
  }
  const removed = existing.filter((row) => !kept.has(row.id));
  if (removed.length > 0) {
    await tx.certification.deleteMany({
      where: { userId, id: { in: removed.map((row) => row.id) } },
    });
  }
  const fields = (cert: (typeof list)[number]) => ({
    name: cert.name,
    issuingOrganization: cert.issuingOrganization,
    issueDate: new Date(cert.issueDate),
    expiryDate: cert.expiryDate ? new Date(cert.expiryDate) : null,
    credentialId: cert.credentialId || null,
    credentialUrl: cert.credentialUrl || null,
  });
  for (const { id, cert } of updates) {
    // The owner predicate rides in the same statement; file columns are never written here.
    const { count } = await tx.certification.updateMany({
      where: { id, userId },
      data: fields(cert),
    });
    // A row another save deleted since the read fails this save, so no file is cleaned up.
    if (count !== 1) {
      throw new Error("A certification was removed by another save");
    }
  }
  if (creates.length > 0) {
    await tx.certification.createMany({
      data: creates.map((cert) => ({ userId, ...fields(cert) })),
    });
  }
  return removed.flatMap((row) =>
    row.fileStoragePath ? [row.fileStoragePath] : [],
  );
}

// ============================================================================
// VERIFICATION HANDLING
// ============================================================================

/**
 * Onboarding-completion adapter over the one submission writer
 * (`lib/verification/submit-request.ts`). Uploads made from the wizard are
 * rows already (unlinked, owned by this user), so the core links them by id
 * with the ownership predicate — the arbitrary-id linking #1224 described is
 * gone. An id-less entry from an older draft is not persistable: the wizard
 * defers verification and the consultant re-uploads from Settings.
 */
async function submitVerificationRequest(
  userId: string,
  consultantProfileId: string,
  body: VerificationBody,
): Promise<{ staged: StagedTrigger[] }> {
  const { verificationLinkedinUrl, verificationNotes, verificationDocuments } =
    body;

  if (!verificationLinkedinUrl?.trim()) {
    throw new Error("LinkedIn URL is required for consultant verification");
  }
  if (!verificationDocuments || verificationDocuments.length === 0) {
    throw new Error("At least one verification document is required");
  }

  // Every upload has a row since rows-at-upload, so only ids are linked; an
  // id-less entry from an older draft is not persistable and defers instead.
  // `id` is required by the schema, so the filter only has to drop drafts.
  const documentIds = verificationDocuments
    .filter(isPersistableVerificationDoc)
    .map((doc) => doc.id);

  const outcome = await submitVerificationRequestCore({
    userId,
    expertProfileId: consultantProfileId,
    notes: verificationNotes || null,
    linkedinUrl: verificationLinkedinUrl,
    documentIds,
    carryOver: false,
  });
  if (!outcome.ok) {
    throw new OnboardingRefusedError(
      outcome.code,
      outcome.message,
      "verificationDocuments",
    );
  }
  // The admin bells were staged inside the submission transaction; the
  // caller attempts them after the response.
  return { staged: outcome.staged };
}

// ============================================================================
// MAIN ENTRY POINT
// ============================================================================

const onboardingUserInclude = {
  expertProfile: { select: { id: true } },
  learnerProfile: true,
  workExperiences: true,
  educations: true,
  certifications: true,
} satisfies Prisma.UserInclude;

type OnboardingUser = Prisma.UserGetPayload<{
  include: typeof onboardingUserInclude;
}>;

type OnboardingResult = {
  success: boolean;
  /** Machine word for a typed refusal (contract or verification core). */
  code?: string;
  /** The payload field the refusal is about; the wizard opens its step. */
  field?: string;
  index?: number;
  // Only the user id and profile ids cross to the client; never the full row.
  user?: {
    id: string;
    expertProfileId: string | null;
    learnerProfileId: string | null;
  };
  error?: string;
  verificationWarning?: string;
  /// True when the consultant finished onboarding without completing the
  /// verification package (LinkedIn + ≥1 document). The profile exists with
  /// verificationStatus PENDING_VERIFICATION; the client uses this to show a
  /// "finish from Settings" message instead of "under review".
  verificationDeferred?: boolean;
};

function onboardingResultUser(
  user: OnboardingUser,
): NonNullable<OnboardingResult["user"]> {
  return {
    id: user.id,
    expertProfileId: user.expertProfile?.id ?? null,
    learnerProfileId: user.learnerProfile?.id ?? null,
  };
}

/** Lost the claim: another request completed onboarding first. */
class OnboardingClaimLostError extends Error {
  constructor() {
    super("onboarding already completed");
    this.name = "OnboardingClaimLostError";
  }
}

async function runOnboardingTransaction(
  userId: string,
  validatedBody: OnboardingData,
  body: unknown,
  provenance: ConsentProvenance,
): Promise<{ user: OnboardingUser; removedCertificateFiles: string[] }> {
  return prisma.$transaction(
    async (tx) => {
      // Claim first: holds the user-row lock, so a racing submit waits here
      // and then sees count 0 instead of rewriting profile rows.
      const claimed = await claimOnboardingCompletion(
        tx,
        userId,
        buildUserUpdateData(validatedBody),
      );
      if (!claimed) throw new OnboardingClaimLostError();

      const profileFkData = await upsertProfileByPath(
        userId,
        validatedBody,
        tx,
      );

      const { removedCertificateFiles } = await persistProfessionalBackground(
        userId,
        profileFkData.expertProfileId,
        body as Record<string, unknown>,
        tx,
      );

      if (profileFkData.expertProfileId) {
        await recomputeProfileCompletion(tx, profileFkData.expertProfileId);
      }

      await recordOnboardingConsent(tx, userId, validatedBody, provenance);

      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        include: onboardingUserInclude,
      });
      return { user, removedCertificateFiles };
    },
    { maxWait: 15000, timeout: 45000 },
  );
}

/**
 * Another request completed onboarding for this user. Success only when it
 * holds the profile of the submitted path; otherwise a typed refusal so this
 * device's answers are not silently dropped. Null means rethrow.
 */
async function recoverIdempotentOnboarding(
  userId: string,
  submittedPath: OnboardingData["path"],
  error: unknown,
): Promise<OnboardingResult | null> {
  const lostRace =
    error instanceof OnboardingClaimLostError ||
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002" &&
      phoneTakenRefusal(error) === null);
  if (!lostRace) return null;
  const existing = await prisma.user.findUnique({
    where: { id: userId },
    include: onboardingUserInclude,
  });
  if (!existing?.onboardingCompleted) return null;
  const pathProfile =
    submittedPath === OnboardingPath.EXPERT
      ? existing.expertProfile
      : existing.learnerProfile;
  if (pathProfile) {
    return { success: true, user: onboardingResultUser(existing) };
  }
  return {
    success: false,
    code: "ALREADY_ONBOARDED",
    error:
      "Your account finished setup on another device. Reload to continue from there.",
  };
}

/** One Sentry event per failed request, only for non-refusal failures. */
function reportUnexpected(error: unknown, op: string) {
  if (error instanceof OnboardingRefusedError || phoneTakenRefusal(error)) {
    return;
  }
  Sentry.captureException(
    new Error(
      `onboarding_${op}_failed: ${error instanceof Error ? error.name : "unknown"}`,
    ),
    { tags: { subsystem: "onboarding", op } },
  );
}

/**
 * Post-transaction consultant verification. Returns a warning string when the
 * profile saved but the verification submission failed; `deferred: true` when
 * the consultant finished without a complete verification package. The policy
 * itself lives in `shouldSubmitVerification` (onboarding-shared) so it stays
 * unit-testable outside this server-only module.
 */
async function maybeSubmitConsultantVerification(
  userId: string,
  updatedUser: OnboardingUser,
  body: unknown,
): Promise<{ warning?: string; deferred?: boolean } | undefined> {
  // Only an account holding an expert profile has anything to verify.
  const expertProfileId = updatedUser.expertProfile?.id;
  if (!expertProfileId) return undefined;

  const verificationBody = body as VerificationBody;
  const { hasDocuments, hasLinkedin } =
    shouldSubmitVerification(verificationBody);

  // Deferred path (#onboarding-ux): the profile is real and saved with the
  // model default PENDING_VERIFICATION ("onboarding complete, awaiting
  // review"); marketplace visibility continues to gate on verification, so a
  // deferred consultant is simply unlisted until they finish from Settings.
  // Whatever LinkedIn they did enter still lands on the User row.
  if (!hasDocuments || !hasLinkedin) {
    if (hasLinkedin) {
      await prisma.user.update({
        where: { id: userId },
        data: {
          linkedinUrl: verificationBody.verificationLinkedinUrl!.trim(),
        },
      });
    }
    return { deferred: true };
  }

  try {
    const { staged } = await submitVerificationRequest(
      userId,
      expertProfileId,
      verificationBody,
    );
    attemptBellsAfterResponse(staged);
    return undefined;
  } catch (verificationError) {
    // #698 OB-3 — never silent: the profile is committed and stays
    // PENDING_VERIFICATION, so the consultant can finish from Settings; the
    // failure itself is paged so ops sees the rate, not just the user.
    Sentry.captureException(
      verificationError instanceof Error
        ? verificationError
        : new Error(String(verificationError)),
      {
        tags: { subsystem: "onboarding", op: "verification-submit" },
        extra: { userId, consultantProfileId: expertProfileId },
      },
    );
    return {
      deferred: true,
      warning:
        "Your profile was saved, but the verification request could not be filed. You can submit it from Settings → Verification.",
    };
  }
}

export async function processOnboardingData(
  userId: string,
  body: unknown,
  provenance: ConsentProvenance,
): Promise<OnboardingResult> {
  const { validateOnboardingData } = await import("./onboarding");

  try {
    const validationResult = validateOnboardingData(body);
    if (!validationResult.success) {
      return refusalResult(
        refusalFromIssues(validationResult.issues, validationResult.error),
        validationResult.error,
      );
    }

    const validatedBody = validationResult.data;
    await assertUserExists(userId);

    let updatedUser: OnboardingUser;
    try {
      const committed = await runOnboardingTransaction(
        userId,
        validatedBody,
        body,
        provenance,
      );
      updatedUser = committed.user;
      await deleteRemovedCertificateFiles(committed.removedCertificateFiles);
    } catch (error: unknown) {
      const recovered = await recoverIdempotentOnboarding(
        userId,
        validatedBody.path,
        error,
      );
      if (recovered) return recovered;
      throw error;
    }

    const verification = await maybeSubmitConsultantVerification(
      userId,
      updatedUser,
      body,
    );

    return {
      success: true,
      user: onboardingResultUser(updatedUser),
      verificationWarning: verification?.warning,
      verificationDeferred: verification?.deferred,
    };
  } catch (error: unknown) {
    reportUnexpected(error, "submit");
    return refusalResult(
      phoneTakenRefusal(error) ?? error,
      "An unknown error occurred while updating onboarding information.",
    );
  }
}
