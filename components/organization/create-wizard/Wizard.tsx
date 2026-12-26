"use client";

import {
  useCallback,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import Link from "next/link";
import { ChevronLeft } from "lucide-react";

import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Button } from "@/components/ui/button";
import { cn } from "@/utils/tailwind";

import { getSteps, readOrgDraft } from "./types";
import type { OrgWizardData } from "./types";
import type { OrganisationDraft } from "@/utils/onboarding-draft";
import { OrgInfoStep } from "./OrgInfoStep";
import { BillingStep } from "./BillingStep";
import { InviteTeamStep } from "./InviteTeamStep";
import { ReviewStep } from "./ReviewStep";

export interface CreateOrganizationWizardProps {
  /**
   * Where Cancel and the first step's back link point. Omitted by the
   * onboarding caller, which has its own header.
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
      {currentStep.key === "invite-team" && <InviteTeamStep {...stepProps} />}
      {currentStep.key === "review" && <ReviewStep {...stepProps} />}
    </>
  );

  // Onboarding draws the heading and the step list itself.
  if (draft) return content;

  const back =
    "mb-2 inline-flex min-h-10 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

  return (
    <div className="mx-auto w-full max-w-4xl">
      {step > 0 ? (
        <button type="button" className={back} onClick={() => goTo(step - 1)}>
          <ChevronLeft className="h-4 w-4" aria-hidden />
          {steps[step - 1].label}
        </button>
      ) : (
        cancelHref && (
          <Link href={cancelHref} className={back}>
            <ChevronLeft className="h-4 w-4" aria-hidden />
            All organisations
          </Link>
        )
      )}
      <PageHeader
        title="New organisation"
        description={`Step ${step + 1} of ${steps.length}: ${currentStep.label}`}
        actions={
          cancelHref && (
            <Button asChild variant="outline" className="min-h-10">
              <Link href={cancelHref}>Cancel</Link>
            </Button>
          )
        }
      />
      <ol aria-label="Steps" className="mb-6 flex gap-2">
        {steps.map((s, index) => (
          <li
            key={s.key}
            aria-current={index === step ? "step" : undefined}
            className="min-w-0 flex-1"
          >
            <span
              className={cn(
                "block h-1.5 rounded-full",
                index <= step ? "bg-foreground" : "bg-foreground/15",
              )}
            />
            <span
              className={cn(
                "mt-1.5 hidden text-[13px] sm:block",
                index === step ? "font-medium" : "text-muted-foreground",
              )}
            >
              {s.label}
            </span>
          </li>
        ))}
      </ol>
      {content}
    </div>
  );
}
