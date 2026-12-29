import { STEP_ORDER } from "@/lib/onboarding/field-map";
import { AGE_OF_MAJORITY } from "@/lib/compliance/age";
import { TERMS_VERSION } from "@/lib/compliance/purpose-codes";
import {
  mobileDoor,
  mobileJson,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import {
  finishOnboarding,
  stepKeyAt,
  submitBody,
} from "@/lib/mobile/v1/onboarding";
import { unauthenticated } from "@/lib/mobile/v1/refusal";
import { loadOnboardingDraft } from "@/lib/onboarding/draft-store";
import { readIdentitySeed } from "@/lib/onboarding/identity-seed";
import { missingAnswers } from "@/lib/onboarding/missing-answers";
import prisma from "@/lib/prisma";
import { DISPLAY_NAME_MAX } from "@/schemas/auth";
import { OnboardingResponse } from "@/schemas/mobile/v1/onboarding";
import { LONG_FORM_TEXT_MAX } from "@/schemas/user";
import {
  BIO_MAX,
  MAX_VERIFICATION_DOCUMENTS,
  VERIFICATION_NOTES_MAX,
} from "@/utils/onboarding";
import { canUseOnboardingGate } from "@/utils/onboarding-completion";
import { processOnboardingData } from "@/utils/onboarding-server";
import {
  canAddExpertIdentity,
  isFullyOnboarded,
} from "@/utils/onboarding-shared";

const RULES = {
  minimumAge: AGE_OF_MAJORITY,
  nameMaxLength: DISPLAY_NAME_MAX,
  bioMaxLength: BIO_MAX,
  textMaxLength: LONG_FORM_TEXT_MAX,
  verificationNotesMaxLength: VERIFICATION_NOTES_MAX,
  verificationDocumentsMax: MAX_VERIFICATION_DOCUMENTS,
  termsVersion: TERMS_VERSION,
};

const GATE_FIELDS = new Set([
  "dateOfBirth",
  "termsAccepted",
  "privacyAccepted",
]);

/** Where the person stands, what is still missing, and the rules the forms follow. */
export const GET = mobileDoor("onboarding", async () => {
  const { user } = await requireMobileUser();
  const seed = await readIdentitySeed(user.id);
  const stored = await loadOnboardingDraft(user.id);
  if (!seed) throw unauthenticated();
  const complete = isFullyOnboarded(user);
  const canAddExpert = canAddExpertIdentity(user);
  const gate =
    !complete &&
    (await canUseOnboardingGate(prisma, {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified === true,
    }));

  const chosen =
    canAddExpert || stored?.path === "EXPERT" ? "EXPERT" : stored?.path;
  const path = chosen === "EXPERT" && !gate ? "EXPERT" : "LEARNER";
  // An organisation is set up on the web, so a draft of one is no choice here.
  const choosing = !chosen || chosen === "ORGANISATION";
  // An account that is complete and cannot add an expert profile has nothing left to answer.
  const open = !complete || canAddExpert;
  const missing = open
    ? missingAnswers({ ...seed, ...stored?.payload, email: seed.email }, path)
    : [];
  if (open && !gate && choosing) {
    missing.unshift({
      field: "path",
      step: "personal",
      code: "REQUIRED",
      message: "Choose what brings you here.",
    });
  }
  const asked = gate
    ? missing.filter((m) => GATE_FIELDS.has(m.field))
    : missing;

  const unfinished = gate ? "GATE" : "WIZARD";

  return mobileJson(OnboardingResponse, {
    state: complete ? "COMPLETE" : unfinished,
    allowedPaths: complete || gate ? [] : ["LEARNER", "EXPERT"],
    canAddExpert,
    steps: (open ? STEP_ORDER[path] : []).map((key) => ({
      key,
      complete:
        key === "review"
          ? asked.length === 0
          : asked.every((answer) => answer.step !== key),
    })),
    missing: asked,
    seed: {
      name: seed.name,
      email: seed.email,
      image: user.image ?? null,
      phone: seed.phone ?? null,
      timezone: seed.timezone ?? null,
      dateOfBirth: seed.dateOfBirth ?? null,
      gender: seed.gender ?? null,
      city: seed.city ?? null,
      country: seed.country ?? null,
      bio: seed.bio ?? null,
      linkedinUrl: seed.linkedinUrl ?? null,
    },
    rules: RULES,
    draft: stored
      ? {
          version: stored.version,
          path: stored.path,
          step: stepKeyAt(stored.path, stored.currentStep),
        }
      : null,
  });
});

/** Finishes onboarding as a learner or an expert, by the web wizard's own function. */
export const POST = mobileDoor("onboarding.submit", async (req) => {
  const session = await requireMobileUser();
  const { id, email } = session.user;
  return finishOnboarding(
    req,
    session,
    "mobile.onboarding",
    async (body, provenance) =>
      processOnboardingData(id, submitBody(body, email).body, provenance),
  );
});
