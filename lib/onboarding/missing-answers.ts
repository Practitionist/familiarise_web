import { STEP_ORDER, stepKeyForField } from "@/lib/onboarding/field-map";
import { hoursProblem, unusableAnswers } from "@/lib/onboarding/check-answers";
import { NO_ROW_ID } from "@/schemas/common/id";
import {
  OnboardingFormDataSchema,
  onboardingSubmitBody,
  validateOnboardingData,
} from "@/utils/onboarding";
import { fieldOfIssue } from "@/utils/onboarding-shared";

export type AppPath = keyof typeof STEP_ORDER;
type StepKey = (typeof STEP_ORDER)[AppPath][number];

export type MissingAnswer = {
  field: string;
  step: StepKey;
  code: "REQUIRED" | "INVALID";
  message: string;
};

// Stand-ins for answers already reported, so the rest of the form is still judged.
const STAND_IN: Record<string, unknown> = {
  name: "Name",
  email: "person@example.com",
  dateOfBirth: new Date("1990-01-01"),
  domain: { id: NO_ROW_ID, name: "-" },
};

const isBlank = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === "" ||
  value === false ||
  (Array.isArray(value) && value.length === 0);

/** A field the web wizard does not ask has no step there; it belongs with the profile. */
function stepOf(field: string, path: AppPath): StepKey {
  const key = stepKeyForField(field);
  const steps: readonly StepKey[] = STEP_ORDER[path];
  return (
    steps.find((step) => step === key) ??
    (path === "EXPERT" ? "professional" : "personal")
  );
}

/**
 * What the answers so far still lack before the submit takes them, by the
 * submit's own schemas: each field once, in the order of the steps.
 */
export function missingAnswers(
  answers: Record<string, unknown>,
  path: AppPath,
): MissingAnswer[] {
  const found = new Map<string, MissingAnswer>();
  const report = (field: string, message: string) => {
    if (found.has(field)) return;
    const code = isBlank(answers[field]) ? "REQUIRED" : "INVALID";
    found.set(field, { field, step: stepOf(field, path), code, message });
  };

  const form: Record<string, unknown> = { ...answers, path };
  for (const { field, message } of unusableAnswers(answers, path)) {
    report(field, message);
    form[field] = STAND_IN[field];
  }
  let parsed = OnboardingFormDataSchema.safeParse(form);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = String(issue.path[0]);
      report(field, issue.message);
      form[field] = STAND_IN[field];
    }
    parsed = OnboardingFormDataSchema.safeParse(form);
  }
  if (parsed.success) {
    const hours = hoursProblem(parsed.data);
    const checked = validateOnboardingData(onboardingSubmitBody(parsed.data));
    for (const issue of checked.success ? [] : checked.issues) {
      const field = fieldOfIssue(issue.path);
      if (field) report(field, issue.message);
    }
    // After the schemas, so hours that are simply absent are reported as absent.
    if (hours) report(hours.field, hours.message);
  }

  const order: readonly StepKey[] = STEP_ORDER[path];
  return [...found.values()].sort(
    (a, b) => order.indexOf(a.step) - order.indexOf(b.step),
  );
}
