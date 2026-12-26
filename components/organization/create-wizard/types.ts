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

  // Step 1 alt: Revenue Rates (only when canHost = true). Stored as basis
  // points to avoid float drift; sum must equal 10000 at submit.
  platformBps: number;
  orgBps: number;
  expertBps: number;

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

export type StepKey =
  "org-info" | "billing" | "revenue-rates" | "invite-team" | "review";

export interface WizardStep {
  key: StepKey;
  label: string;
  subtitle: string;
}

/**
 * The answers and sub-step as this server can take them. With host
 * organisations off, a saved host choice is dropped, so it neither adds the
 * rates step nor is sent, and answers left with no capability go back to the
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
  const steps = getSteps({ canSponsor, canHost });
  const index =
    canSponsor || canHost
      ? Math.max(
          0,
          steps.findIndex((s) => s.key === draft.stepKey),
        )
      : 0;
  return { answers, steps, index };
}

/**
 * Returns the ordered list of wizard steps for a given capability shape.
 *
 * canSponsor-only: Org Info → Billing → Invite Team → Review    (4 steps)
 * canHost-only:    Org Info → Revenue Rates → Invite Team → Review (4 steps)
 * both (HYBRID):   Org Info → Billing → Revenue Rates → Invite Team → Review (5 steps)
 *
 * An org that has neither capability is a misconfiguration — the wizard
 * submit button validates at least one is set before advancing.
 */
export function getSteps(capabilities: {
  canSponsor: boolean;
  canHost: boolean;
}): WizardStep[] {
  const { canSponsor, canHost } = capabilities;

  return [
    {
      key: "org-info",
      label: "Organisation",
      subtitle:
        "Tell us about your organisation. You can always update this later.",
    },
    ...(canSponsor
      ? [
          {
            key: "billing" as const,
            label: "Billing",
            subtitle:
              "Choose how your organisation pays for its members' sessions.",
          },
        ]
      : []),
    ...(canHost
      ? [
          {
            key: "revenue-rates" as const,
            label: "Revenue Rates",
            subtitle:
              "Configure how earnings are split between the platform, your organisation, and experts.",
          },
        ]
      : []),
    {
      key: "invite-team",
      label: "Invite Team",
      subtitle: "Invite your team members by email.",
    },
    {
      key: "review",
      label: "Review",
      subtitle: "Review everything and launch your organisation.",
    },
  ];
}
