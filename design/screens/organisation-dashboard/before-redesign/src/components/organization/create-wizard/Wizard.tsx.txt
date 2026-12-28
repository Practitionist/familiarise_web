"use client";

import React, {
  useCallback,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import Link from "next/link";
import { Check, X } from "lucide-react";
import { cn } from "@/utils/tailwind";

import { getSteps, readOrgDraft } from "./types";
import type { OrgWizardData } from "./types";
import type { OrganisationDraft } from "@/utils/onboarding-draft";
import { OrgInfoStep } from "./OrgInfoStep";
import { BillingStep } from "./BillingStep";
import { RevenueRatesStep } from "./RevenueRatesStep";
import { InviteTeamStep } from "./InviteTeamStep";
import { ReviewStep } from "./ReviewStep";

export interface CreateOrganizationWizardProps {
  /**
   * Where the "Familiarise" brand link and the Cancel button point. When
   * omitted the brand + cancel controls are hidden — used by the onboarding
   * caller, which has its own header.
   */
  cancelHref?: string;
  /**
   * Called when the user hits Back on the first wizard step (Org Info).
   * The onboarding caller uses this to pop back to the role picker so the
   * user can change their mind — the dashboard caller leaves it undefined
   * and relies on `cancelHref` instead.
   */
  onCancel?: () => void;
  /**
   * First-time owner only: onboarding fields completed atomically with the
   * org create (role, profile, consent, `onboardingCompleted`).
   */
  onboarding?: Record<string, unknown>;
  /** Called after the Review step's launch succeeds, before navigation. */
  afterLaunch?: (orgId: string) => Promise<void> | void;
  /** Override the post-launch redirect target. */
  finalRedirectPath?: (orgId: string) => string;
  /**
   * Whether host orgs are enabled (ENABLE_HOST_ORGS). The flag is server-only,
   * so every render site reads it; off, the host choice is hidden, because the
   * POST refuses it with HOST_ORGS_GATED.
   */
  hostOrgsEnabled: boolean;
  /**
   * Where the sub-step and the answers live when the caller saves them (the
   * onboarding wizard). Without it the wizard keeps them itself.
   */
  draft?: [OrganisationDraft, Dispatch<SetStateAction<OrganisationDraft>>];
}

export function CreateOrganizationWizard({
  cancelHref,
  onCancel,
  onboarding,
  afterLaunch,
  finalRedirectPath,
  hostOrgsEnabled,
  draft,
}: CreateOrganizationWizardProps) {
  const local = useState<OrganisationDraft>({});
  const [state, setState] = draft ?? local;
  // Retained for backwards compatibility with `stepProps.isSubmitting`; the
  // final POST now happens in ReviewStep, so no mid-flight submits here.
  const [isSubmitting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const {
    answers: wizardData,
    steps,
    index: step,
  } = readOrgDraft(state, hostOrgsEnabled);
  const goTo = (target: number) =>
    setState((prev) => ({ ...prev, stepKey: steps[target]?.key }));

  const keep = useCallback(
    (partial: Partial<OrgWizardData>) =>
      setState((prev) => ({
        ...prev,
        answers: { ...prev.answers, ...partial },
      })),
    [setState],
  );

  // Org creation is deferred to the Review step. Earlier steps are pure
  // state mutations on `wizardData` — that avoids orphan Organization rows
  // if a user drops out mid-wizard and makes the "Create Organization"
  // action happen at the point the user actually commits (review), not on
  // step 1. See docs/onboarding/01-system-reference.md.
  const handleNext = (stepData: Partial<OrgWizardData>) => {
    setCreateError(null);
    // The next step list may differ: Next can switch a capability on or off.
    const next = getSteps({
      canSponsor: stepData.canSponsor ?? wizardData.canSponsor ?? true,
      canHost: stepData.canHost ?? wizardData.canHost ?? false,
    });
    const at = next.findIndex((s) => s.key === steps[step].key);
    keep(stepData);
    setState((prev) => ({
      ...prev,
      stepKey: next[Math.min(at + 1, next.length - 1)].key,
    }));
  };

  // On step 0, "Back" exits the wizard via `onCancel` (the onboarding caller
  // returns to the step before it). Subsequent steps just decrement.
  const handleBack = () => {
    if (step === 0) {
      onCancel?.();
      return;
    }
    goTo(step - 1);
  };
  const handleGoToStep = (target: number) => goTo(target);

  const stepProps = {
    onNext: handleNext,
    onBack: handleBack,
    onGoToStep: handleGoToStep,
    onDraftChange: draft ? keep : undefined,
    initialData: wizardData,
    isSubmitting,
    onboarding,
    afterLaunch,
    finalRedirectPath,
    // Expose whether Back is meaningful on this step. OrgInfoStep reads
    // this to decide if its Back button should render.
    canGoBack: step > 0 || !!onCancel,
    // #863 — OrgInfoStep hides the host capability when host orgs are off.
    hostOrgsEnabled,
  };

  const currentStep = steps[step];

  const content = (
    <>
      {createError && (
        <div className="mb-4 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {createError}
        </div>
      )}
      {currentStep.key === "org-info" && <OrgInfoStep {...stepProps} />}
      {currentStep.key === "billing" && <BillingStep {...stepProps} />}
      {currentStep.key === "revenue-rates" && (
        <RevenueRatesStep {...stepProps} />
      )}
      {currentStep.key === "invite-team" && <InviteTeamStep {...stepProps} />}
      {currentStep.key === "review" && <ReviewStep {...stepProps} />}
    </>
  );

  // Onboarding draws the heading and the step list itself.
  if (draft) return content;

  return (
    <div className="min-h-screen bg-zinc-50">
      {/* Header */}
      {cancelHref && (
        <header className="sticky top-0 z-40 bg-white/80 backdrop-blur-xl border-b border-zinc-200/50">
          <div className="container mx-auto px-4 py-4 flex items-center justify-between max-w-3xl">
            <Link
              href={cancelHref}
              className="text-sm font-semibold text-zinc-900 hover:text-zinc-700"
            >
              Familiarise
            </Link>
            <div className="flex items-center gap-4">
              <span className="text-sm text-zinc-500">
                Step {step + 1} of {steps.length}
              </span>
              <Link
                href={cancelHref}
                className="flex items-center gap-1 text-sm text-zinc-500 hover:text-zinc-900 transition-colors"
                title="Cancel setup"
              >
                <X className="w-4 h-4" />
                <span className="hidden sm:inline">Cancel</span>
              </Link>
            </div>
          </div>
        </header>
      )}

      {/* Main content */}
      <main className="container mx-auto px-4 py-8 max-w-3xl">
        {/* Stepper */}
        <div className="flex items-start justify-between mb-8">
          {steps.map((s, index) => (
            <React.Fragment key={s.key}>
              <div className="flex flex-col items-center">
                <div
                  className={cn(
                    "w-9 h-9 rounded-full flex items-center justify-center text-sm font-medium border-2 transition-all",
                    index < step &&
                      "bg-primary border-primary text-primary-foreground",
                    index === step &&
                      "bg-primary border-primary text-primary-foreground ring-4 ring-primary/20",
                    index > step &&
                      "border-muted-foreground/30 text-muted-foreground",
                  )}
                >
                  {index < step ? <Check className="w-4 h-4" /> : index + 1}
                </div>
                <span
                  className={cn(
                    "text-xs mt-1.5 text-center max-w-[96px]",
                    index <= step
                      ? "text-primary font-medium"
                      : "text-muted-foreground",
                  )}
                >
                  {s.label}
                </span>
              </div>
              {index < steps.length - 1 && (
                <div
                  className={cn(
                    "flex-1 h-0.5 mx-2 mt-[18px] transition-colors",
                    index < step ? "bg-primary" : "bg-muted-foreground/20",
                  )}
                />
              )}
            </React.Fragment>
          ))}
        </div>

        <div className="mb-5 text-center">
          <h1 className="text-2xl font-semibold">{currentStep.label}</h1>
          <p className="mt-1 text-sm text-zinc-600">{currentStep.subtitle}</p>
        </div>
        {content}
      </main>
    </div>
  );
}
