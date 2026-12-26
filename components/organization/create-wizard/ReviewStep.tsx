"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Check, X, Loader2 } from "lucide-react";
import { ACTION_LINK, MUTED, Panel } from "@/components/onboarding/parts";
import { OnboardingNotice } from "@/components/onboarding/OnboardingNotice";
import { cn } from "@/utils/tailwind";
import { z } from "zod";
import { getSteps } from "./types";
import { StepButtons } from "./StepButtons";
import type { StepProps } from "./types";
import { PAY_WORDS } from "./words";
import {
  ORG_DIRECTORY_TYPE_LABEL,
  memberRoleLabel,
  narrowFundingSource,
  narrowSelfServiceRole,
  orgSizeBucketLabel,
} from "@/lib/labels/org-labels";
import {
  CreateOrganizationPayloadSchema,
  CreateOrganizationResponseSchema,
  CreateInvitationPayloadSchema,
  CreateInvitationResponseSchema,
} from "@/schemas/organizations";
import {
  parseJsonResponse,
  validateOutboundPayload,
  ApiResponseError,
} from "@/lib/fetch-helpers";
import { humanizeOrgError } from "@/lib/labels/org-errors";
import { STATE_NUMERIC_TO_NAME } from "@/lib/compliance/state-codes";
import { registeredAddressBody } from "@/schemas/registered-address";
import { fetchWithIdentity } from "@/lib/auth/identity-header";

interface InviteResult {
  email: string;
  ok: boolean;
  error?: string;
}

/**
 * Shape of the `detail` field that our routes attach when a Zod schema
 * rejects an inbound body — `parsed.error.flatten()` from the server.
 * Modeled as a Zod schema (rather than an interface + `as` cast) so we
 * get a single safeParse instead of a chain of `typeof === "object"`
 * narrowings, and so a future server change to the detail shape fails
 * a typed parse instead of silently `as`-casting through `unknown`.
 */
const ZodFlattenedErrorSchema = z.object({
  fieldErrors: z.record(z.string(), z.array(z.string())).optional(),
  formErrors: z.array(z.string()).optional(),
});

/**
 * Pull the first field-level message out of a Zod `.flatten()` envelope
 * so the Review step can show a useful inline message ("billingEmail:
 * Invalid email") instead of swallowing it behind a generic "Invalid
 * body". Returns `null` when `detail` doesn't match the Zod-flattened
 * shape so callers can fall through to a higher-level fallback.
 */
function extractFirstFieldError(detail: unknown): string | null {
  const parsed = ZodFlattenedErrorSchema.safeParse(detail);
  if (!parsed.success) return null;
  const { fieldErrors, formErrors } = parsed.data;
  if (fieldErrors) {
    for (const [field, msgs] of Object.entries(fieldErrors)) {
      const first = msgs[0];
      if (first) return `${field}: ${first}`;
    }
  }
  return formErrors?.[0] ?? null;
}

/**
 * Lift a launch-flow Error into user-facing copy. ApiResponseError
 * carries the structured detail so we can route through Zod-flattened
 * field errors first, then the humanised server message, then a final
 * fallback. Any other thrown error (network, parsing) gets the fallback.
 */
function describeLaunchError(err: unknown): string {
  if (err instanceof ApiResponseError) {
    const fieldMsg = extractFirstFieldError(err.detail);
    if (fieldMsg) return fieldMsg;
    return humanizeOrgError(err.message, err.code);
  }
  return "We couldn't finish that. Please check your connection and try again.";
}

// PATCH /api/organizations/[orgId] returns the updated org (or
// `{ ok: true }`); the wizard doesn't read the body, only `res.ok`.
// Passthrough schema lets parseJsonResponse own the success/error split
// instead of the previous bespoke fetch + json + cast triplet.

export function ReviewStep({
  onBack,
  onGoToStep,
  initialData,
  onboarding,
  afterLaunch,
  finalRedirectPath,
  onDraftChange,
}: StepProps) {
  const embedded = !!onDraftChange;
  const router = useRouter();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [inviteResults, setInviteResults] = useState<InviteResult[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  // #1132 follow-up — launch is resumable within this mount. Creation is
  // deferred to this step precisely so mid-wizard drop-off writes nothing,
  // but that made a PARTIAL failure unrecoverable: the org row existed, a
  // retry re-POSTed the same slug, and the server's SLUG_TAKEN 409 stranded
  // a half-configured orphan with no path forward. Once POST succeeds the
  // id is pinned here and retries skip straight to the failed follow-up
  // step. (A full page reload still loses the pin — full cross-reload
  // resume would need a server-side draft, deliberately out of scope.)
  const createdOrgIdRef = useRef<string | null>(null);

  const emails = initialData.inviteEmails ?? [];
  const canSponsor = initialData.canSponsor ?? true;
  const canHost = initialData.canHost ?? false;
  const memberPersona = canSponsor ? "LEARNER" : "EXPERT";

  const addressBody =
    initialData.registeredAddress &&
    registeredAddressBody(initialData.registeredAddress);

  // Derive step indices from the same getSteps logic used in page.tsx
  const steps = getSteps({ canSponsor, canHost });
  const idx = (key: string) => steps.findIndex((s) => s.key === key);

  const handleLaunch = async () => {
    if (!initialData.name || !initialData.billingEmail) {
      setError(
        "Missing organisation name or billing email. Please go back and add them.",
      );
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      // Step 1 — create the organization. Deferred from step 0 of the
      // wizard so a user who drops out mid-flow doesn't leave an orphan
      // Organization row; the commitment happens here at launch.
      //
      // Validate the outbound body before opening the network connection —
      // catches malformed wizard state (missing email, name too long, etc)
      // before the server returns a generic 400.
      //
      // Idempotent on retry (#1132 follow-up): if a previous attempt already
      // created the org, resume from the step that failed instead of
      // re-POSTing into a permanent SLUG_TAKEN.
      let orgId = createdOrgIdRef.current;
      if (!orgId) {
        const createPayload = validateOutboundPayload(
          CreateOrganizationPayloadSchema,
          {
            name: initialData.name,
            billingEmail: initialData.billingEmail,
            canSponsor,
            canHost,
            description: initialData.description || undefined,
            industry: initialData.industry || undefined,
            sizeBucket: initialData.sizeBucket || undefined,
            directoryType: initialData.directoryType,
            website: initialData.website || undefined,
            ...(canSponsor
              ? {
                  fundingSource: initialData.fundingSource ?? "PERSONAL",
                  paymentTermsDays: initialData.paymentTermsDays ?? 60,
                  gstStateCode: initialData.gstStateCode,
                  ...addressBody,
                }
              : {}),
            ...(onboarding ? { onboarding } : {}),
          },
        );
        const createRes = await fetch("/api/organizations", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(createPayload),
        });
        const created = await parseJsonResponse(
          createRes,
          CreateOrganizationResponseSchema,
          "Failed to create organisation",
        );
        orgId = created.organization.id;
        createdOrgIdRef.current = orgId;
      }

      // Step 2 — send invitations in parallel. Individual failures surface
      // via the per-row InviteResult without blocking launch.
      if (emails.length > 0) {
        const inviteRoleNarrowed = narrowSelfServiceRole(
          initialData.inviteRole,
        );
        const results = await Promise.allSettled(
          emails.map(async (email) => {
            const invitePayload = validateOutboundPayload(
              CreateInvitationPayloadSchema,
              // A MEMBER joins as a learner, or as an expert where nothing is sponsored.
              {
                email,
                role: inviteRoleNarrowed,
                persona: inviteRoleNarrowed === "MEMBER" ? memberPersona : null,
              },
            );
            const res = await fetchWithIdentity(
              `/api/organizations/${orgId}/invitations`,
              {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(invitePayload),
              },
            );
            await parseJsonResponse(
              res,
              CreateInvitationResponseSchema,
              `Failed to invite ${email}`,
            );
            return email;
          }),
        );

        const mapped: InviteResult[] = results.map((r, i) => ({
          email: emails[i],
          ok: r.status === "fulfilled",
          error:
            r.status === "rejected" ? describeLaunchError(r.reason) : undefined,
        }));
        setInviteResults(mapped);

        // Wait briefly to show results before navigating
        await new Promise((r) => setTimeout(r, 1500));
      }

      // Onboarding already committed with the org; this hook is cleanup only,
      // so a failure here never blocks landing on the new dashboard.
      if (afterLaunch) {
        try {
          await afterLaunch(orgId);
        } catch {
          // Best-effort: the draft row expires on its own.
        }
      }

      const target = finalRedirectPath
        ? finalRedirectPath(orgId)
        : `/dashboard/organization/${orgId}/home`;
      router.push(target);
    } catch (err) {
      setError(describeLaunchError(err));
      setIsSubmitting(false);
    }
  };

  const change = (title: string, stepKey: string) => (
    <button
      type="button"
      onClick={() => onGoToStep?.(idx(stepKey))}
      disabled={isSubmitting}
      className={ACTION_LINK}
    >
      Change<span className="sr-only"> {title}</span>
    </button>
  );

  const facts = (rows: [string, React.ReactNode][]) => (
    <dl className="grid gap-3.5">
      {rows.map(([label, value]) => (
        <div key={label} className="min-w-0">
          <dt className={MUTED}>{label}</dt>
          <dd className="break-words font-semibold">{value}</dd>
        </div>
      ))}
    </dl>
  );

  // Narrow through the Zod enums — same path the edit steps use — so
  // the review screen matches what the server will accept verbatim.
  const fundingSource = narrowFundingSource(initialData.fundingSource);
  const inviteRole = narrowSelfServiceRole(initialData.inviteRole);
  const does = [
    canSponsor && "Pays for its members’ sessions",
    canHost && "Hosts experts",
  ]
    .filter(Boolean)
    .join(", and ");

  const optional: [string, string | undefined][] = [
    ["What it does", initialData.description],
    [
      "Type of place",
      initialData.directoryType &&
        ORG_DIRECTORY_TYPE_LABEL[initialData.directoryType],
    ],
    ["Industry", initialData.industry],
    [
      "Size",
      initialData.sizeBucket
        ? orgSizeBucketLabel(initialData.sizeBucket)
        : undefined,
    ],
    ["Website", initialData.website],
  ];
  const share = (bps: number) => `${(bps / 100).toFixed(2)}%`;

  return (
    <div className="space-y-5">
      {inviteResults && (
        <Panel title="Invitations">
          <ul className="space-y-1">
            {inviteResults.map((r) => (
              <li key={r.email} className="flex flex-wrap items-center gap-2">
                {r.ok ? (
                  <Check className="h-4 w-4 text-emerald-700" />
                ) : (
                  <X className="h-4 w-4 text-red-700" />
                )}
                <span className="break-all">{r.email}</span>
                <span className={r.ok ? "sr-only" : "text-red-700"}>
                  {r.ok ? "sent" : r.error}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {error && (
        <OnboardingNotice title="We couldn’t finish that">
          {error}
        </OnboardingNotice>
      )}

      <div className="grid items-start gap-5 xl:grid-cols-2">
        <Panel
          title="Your organisation"
          aside={change("Your organisation", "org-info")}
        >
          {facts([
            ["Name", initialData.name || "Not added"],
            ["Billing email", initialData.billingEmail || "Not added"],
            ["What it does here", does],
            ...optional.flatMap(([label, value]): [string, string][] =>
              value ? [[label, value]] : [],
            ),
          ])}
        </Panel>

        {canSponsor && (
          <Panel title="Billing" aside={change("Billing", "billing")}>
            {facts([
              ["How it pays", PAY_WORDS[fundingSource].title],
              [
                "GST state",
                initialData.gstStateCode
                  ? (STATE_NUMERIC_TO_NAME[initialData.gstStateCode] ??
                    initialData.gstStateCode)
                  : "Not added",
              ],
              [
                "Registered address",
                addressBody
                  ? [
                      addressBody.registeredAddressLine1,
                      addressBody.registeredAddressLine2,
                      addressBody.registeredCity,
                      addressBody.registeredPostalCode,
                    ]
                      .filter(Boolean)
                      .join(", ")
                  : "Not added",
              ],
            ])}
          </Panel>
        )}

        {canHost && (
          <Panel
            title="Revenue rates"
            aside={change("Revenue rates", "revenue-rates")}
          >
            {facts([
              ["Platform", share(initialData.platformBps ?? 1000)],
              ["Organisation", share(initialData.orgBps ?? 1000)],
              ["Expert", share(initialData.expertBps ?? 8000)],
            ])}
            <p className={cn("mt-3", MUTED)}>
              This split is not saved at launch. Set it under Payouts, Rate
              cards &amp; routing once a platform admin approves your
              organisation. Until you do, the standard split of 10% platform,
              10% organisation and 80% expert applies.
            </p>
          </Panel>
        )}

        <Panel title="Your team" aside={change("Your team", "invite-team")}>
          {emails.length > 0 ? (
            facts([
              [
                "To invite",
                <ul key="emails">
                  {emails.map((email) => (
                    <li key={email} className="break-all">
                      {email}
                    </li>
                  ))}
                </ul>,
              ],
              [
                "They join as",
                memberRoleLabel(
                  inviteRole,
                  inviteRole === "MEMBER" ? memberPersona : null,
                ),
              ],
            ])
          ) : (
            <p>No invitations. You can invite people later.</p>
          )}
        </Panel>
      </div>

      <StepButtons
        embedded={embedded}
        onBack={onBack}
        backDisabled={isSubmitting}
        onClick={handleLaunch}
        disabled={isSubmitting}
        label={
          isSubmitting ? (
            <>
              <Loader2 className="mr-1 h-4 w-4 animate-spin" /> Creating…
            </>
          ) : (
            "Create organisation"
          )
        }
      />
    </div>
  );
}
