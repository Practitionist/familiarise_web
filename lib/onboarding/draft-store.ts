import { Prisma } from "@prisma/client";
import { lockUnerasedUserTx } from "@/lib/compliance/erasure/live-owner";
import prisma from "@/lib/prisma";
import {
  prepareDraftForPersist,
  readStoredDraftPayload,
  type OnboardingDraftSnapshot,
  type SaveDraftActionResult,
} from "@/utils/onboarding-draft";
import {
  canAddExpertIdentity,
  type OnboardingStateUser,
} from "@/utils/onboarding-shared";

/**
 * The one draft row of a person, shared by the web wizard and the app. It is a
 * convenience cache and never an authorization input. Saves are CAS on
 * `OnboardingDraft.version`; a stale base returns DRAFT_CONFLICT.
 */

/** A finished account has no draft to keep, except while adding an identity. */
export function mayKeepDraft(user: OnboardingStateUser): boolean {
  return user.onboardingCompleted !== true || canAddExpertIdentity(user);
}

/** `ERASED`: the account is gone, so its session counts for nothing. */
type SaveDraftResult =
  SaveDraftActionResult | { success: false; code: "ERASED" };

export async function saveOnboardingDraft(
  userId: string,
  input: unknown,
): Promise<SaveDraftResult> {
  const prepared = prepareDraftForPersist(input);
  if (prepared === null) {
    return { success: false, error: "Invalid or oversized draft payload" };
  }

  const data = {
    path: prepared.path,
    currentStep: prepared.currentStep,
    payload: prepared.payload as Prisma.InputJsonValue,
  };
  const { count } = await prisma.onboardingDraft.updateMany({
    where: { userId, version: prepared.baseVersion },
    data: { ...data, version: { increment: 1 } },
  });
  if (count === 1) return { success: true, version: prepared.baseVersion + 1 };

  if (prepared.baseVersion === 0) {
    try {
      // The lock orders this insert against an erasure, which deletes the drafts it can see.
      const saved = await prisma.$transaction(async (tx) => {
        if (!(await lockUnerasedUserTx(tx, userId))) return false;
        await tx.onboardingDraft.create({
          data: { userId, ...data, version: 1 },
        });
        return true;
      });
      return saved
        ? { success: true, version: 1 }
        : { success: false, code: "ERASED" };
    } catch (error) {
      const raced =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002";
      if (!raced) throw error;
    }
  }

  const stored = await prisma.onboardingDraft.findUnique({
    where: { userId },
    select: { version: true },
  });
  return {
    success: false,
    code: "DRAFT_CONFLICT",
    error: "Newer edits were saved on another device.",
    currentVersion: stored?.version ?? 0,
  };
}

export async function loadOnboardingDraft(
  userId: string,
): Promise<OnboardingDraftSnapshot | null> {
  const draft = await prisma.onboardingDraft.findUnique({
    where: { userId },
    select: { path: true, currentStep: true, payload: true, version: true },
  });

  if (!draft) return null;

  // A quarantined payload also invalidates the step: resuming at step 4 of a
  // form whose answers were just discarded drops the user into a blank
  // later step with no way to see what they are missing.
  const { payload, reason } = readStoredDraftPayload(draft.payload);
  return {
    path: draft.path,
    currentStep: reason === null ? draft.currentStep : 0,
    payload,
    version: draft.version,
    quarantined: reason !== null,
  };
}

/** Idempotent: called after a completed onboarding and when a person starts over. */
export async function clearOnboardingDraft(userId: string): Promise<void> {
  await prisma.onboardingDraft.deleteMany({ where: { userId } });
}
