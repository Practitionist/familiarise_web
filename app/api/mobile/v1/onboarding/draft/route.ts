import {
  mobileDoor,
  mobileEmpty,
  mobileJson,
  readMobileBody,
  requireMobileUser,
} from "@/lib/mobile/v1/door";
import { spend } from "@/lib/mobile/v1/limits";
import { stepIndexOf, stepKeyAt } from "@/lib/mobile/v1/onboarding";
import {
  MobileRefusal,
  fieldRefusal,
  unauthenticated,
} from "@/lib/mobile/v1/refusal";
import {
  clearOnboardingDraft,
  loadOnboardingDraft,
  mayKeepDraft,
  saveOnboardingDraft,
} from "@/lib/onboarding/draft-store";
import { onboardingDraftLimiter } from "@/lib/rate-limit";
import {
  ANSWER_FIELDS,
  DraftResponse,
  DraftSavedResponse,
  SaveDraftRequest,
} from "@/schemas/mobile/v1/onboarding";

const SEEN = new Set<string>([...ANSWER_FIELDS, "path"]);

/** The answers kept so far, the same row the web wizard keeps. */
export const GET = mobileDoor("onboarding.draft", async () => {
  const { user } = await requireMobileUser();
  const stored = await loadOnboardingDraft(user.id);
  if (!stored) return mobileJson(DraftResponse, { draft: null });
  const answers: Record<string, unknown> = {};
  for (const field of ANSWER_FIELDS) {
    const value = stored.payload[field];
    if (value === undefined) continue;
    answers[field] =
      value instanceof Date ? value.toISOString().slice(0, 10) : value;
  }
  return mobileJson(DraftResponse, {
    draft: {
      version: stored.version,
      path: stored.path,
      step: stepKeyAt(stored.path, stored.currentStep),
      answers,
      discarded: stored.quarantined,
    },
  });
});

/** Saves over the version the edits started from, and refuses when a newer one was saved. */
export const PUT = mobileDoor("onboarding.draft-save", async (req) => {
  const { user } = await requireMobileUser();
  if (!mayKeepDraft(user)) {
    throw new MobileRefusal({
      code: "ALREADY_ONBOARDED",
      httpStatus: 409,
      userMessage: "Your account is already set up.",
    });
  }
  await spend(onboardingDraftLimiter, user.id);
  const { baseVersion, path, step, answers } = await readMobileBody(
    req,
    SaveDraftRequest,
  );
  // What the web keeps and the app never sees (an organisation's answers) stays in the row.
  const stored = await loadOnboardingDraft(user.id);
  const unseen = Object.entries(stored?.payload ?? {}).filter(
    ([field]) => !SEEN.has(field),
  );
  const saved = await saveOnboardingDraft(user.id, {
    baseVersion,
    path,
    currentStep: stepIndexOf(path, step),
    payload: {
      ...answers,
      ...Object.fromEntries(unseen),
      ...(path ? { path } : {}),
    },
  });
  if (saved.success) {
    return mobileJson(DraftSavedResponse, { version: saved.version });
  }
  if (saved.code === "ERASED") throw unauthenticated();
  if (saved.code === "DRAFT_CONFLICT") {
    throw new MobileRefusal({
      code: "DRAFT_CONFLICT",
      httpStatus: 409,
      userMessage: "Newer answers were saved on another device.",
    });
  }
  throw fieldRefusal(
    "answers",
    "These answers can't be saved. Shorten the long ones.",
  );
});

export const DELETE = mobileDoor("onboarding.draft-clear", async () => {
  const { user } = await requireMobileUser();
  await clearOnboardingDraft(user.id);
  return mobileEmpty(204);
});
