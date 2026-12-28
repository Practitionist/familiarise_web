// Self-service-facing subsets of FundingSource and OrgRole are defined
// as Zod enums in lib/labels/org-labels.ts
// (SelfServiceFundingSource / SelfServiceMemberRole). The wizard reuses
// those directly rather than redeclaring them here — single source of
// truth for the subset.
import type { OrgDirectoryType } from "@prisma/client";

import type {
  SelfServiceFundingSource,
  SelfServiceMemberRole,
} from "@/lib/labels/org-labels";
import type { RegisteredAddressForm } from "@/schemas/registered-address";
import type { OrganisationDraft } from "@/utils/onboarding-draft";

export interface OrgWizardData {
  // Step 0: Org Info
  name: string;
  // Capabilities replace the old kind enum. An org either sponsors
  // bookings, hosts experts, or both (HYBRID is just both true).
  canSponsor: boolean;
  canHost: boolean;
  description: string;
  industry: string;
  sizeBucket: string;
  directoryType?: OrgDirectoryType;
  website: string;
  billingEmail: string;

  // Step 1: Billing (only when canSponsor = true)
  fundingSource?: SelfServiceFundingSource;
  /** Kept with a saved draft only: the Personal rail was confirmed. */
  personalAcknowledged?: boolean;
  paymentTermsDays: number; // meaningful when fundingSource = INVOICE
  gstStateCode?: string;
  registeredAddress?: RegisteredAddressForm;

  // Step 2: Invite Team
  /** Kept with a saved draft only: typed and not yet added. */
  inviteInput?: string;
  inviteEmails: string[];
  inviteRole: SelfServiceMemberRole;
}

export interface StepProps {
  onNext: (data: Partial<OrgWizardData>) => void;
  onBack: () => void;
  /** Answers as they are typed; set only where they are saved as a draft. */
  onDraftChange?: (partial: Partial<OrgWizardData>) => void;
  onGoToStep?: (step: number) => void;
  initialData: Partial<OrgWizardData>;
  isSubmitting?: boolean;
  /**
   * Whether a Back action is meaningful at the current step. True on all
   * steps beyond the first; true on the first step only when the caller
   * provided an `onCancel` to exit the wizard. The first-step component
   * (`OrgInfoStep`) reads this to decide whether to render its own Back
   * button.
   */
  canGoBack?: boolean;
  /** ENABLE_HOST_ORGS as the server reads it; the host choice is hidden when off. */
  hostOrgsEnabled: boolean;
  /**
   * First-time owner only: the gate fields sent with `POST /api/organizations`,
   * which completes onboarding in the org-create transaction.
   */
  onboarding?: Record<string, unknown>;
  /**
   * Optional hook for the Review step: runs after the launch succeeds, before
   * navigation. The onboarding caller clears its draft here.
   */
  afterLaunch?: (orgId: string) => Promise<void> | void;
  /**
   * Optional override for the post-launch redirect target. Defaults to
   * `/dashboard/organization/{orgId}/home`.
   */
  finalRedirectPath?: (orgId: string) => string;
}

export type StepKey = "org-info" | "billing" | "invite-team" | "review";

export interface WizardStep {
  key: StepKey;
  label: string;
}

/**
 * The answers and sub-step as this server can take them. With host
 * organisations off, a saved host choice is dropped, so it is never sent, and answers left with no capability go back to the
 * first screen to be chosen again.
 */
export function readOrgDraft(
  draft: OrganisationDraft,
  hostOrgsEnabled: boolean,
) {
  const answers: Partial<OrgWizardData> = hostOrgsEnabled
    ? { ...draft.answers }
    : { ...draft.answers, canHost: false };
  const canSponsor = answers.canSponsor ?? true;
  const canHost = answers.canHost ?? false;
  const steps = getSteps({ canSponsor });
  const index =
    canSponsor || canHost
      ? Math.max(
          0,
          steps.findIndex((s) => s.key === draft.stepKey),
        )
      : 0;
  return { answers, steps, index };
}

/** The wizard's steps; an organisation that doesn't pay is never asked how. */
export function getSteps({
  canSponsor,
}: {
  canSponsor: boolean;
}): WizardStep[] {
  return [
    { key: "org-info", label: "Your organisation" },
    ...(canSponsor ? [{ key: "billing" as const, label: "How it pays" }] : []),
    { key: "invite-team", label: "Your team" },
    { key: "review", label: "Check" },
  ];
}
