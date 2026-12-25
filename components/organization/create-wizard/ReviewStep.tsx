"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Pencil, Check, X, Loader2 } from "lucide-react";
import { ACTION_LINK, Panel } from "@/components/onboarding/parts";
import { z } from "zod";
import { getSteps } from "./types";
import { StepButtons } from "./StepButtons";
import type { StepProps } from "./types";
import {
  deriveCapabilityKind,
  CAPABILITY_LABEL,
  CAPABILITY_BADGE_CLASS,
  FUNDING_SOURCE_LABEL,
  FUNDING_SOURCE_BADGE_CLASS,
  MEMBER_ROLE_LABEL,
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
  const capability = deriveCapabilityKind(canSponsor, canHost);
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

  const Section = ({
    title,
    stepKey,
    children,
  }: {
    title: string;
    stepKey: string;
    children: React.ReactNode;
  }) =>
    embedded ? (
      <Panel
        title={title}
        aside={
          <button
            type="button"
            onClick={() => onGoToStep?.(idx(stepKey))}
            disabled={isSubmitting}
            className={ACTION_LINK}
          >
            Change<span className="sr-only"> {title}</span>
          </button>
        }
      >
        <div className="space-y-1">{children}</div>
      </Panel>
    ) : (
      <Card>
        <CardHeader className="flex flex-row items-center justify-between py-3 px-4">
          <CardTitle className="text-sm font-medium">{title}</CardTitle>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => onGoToStep?.(idx(stepKey))}
            disabled={isSubmitting}
          >
            <Pencil className="h-3 w-3 mr-1" /> Edit
          </Button>
        </CardHeader>
        <CardContent className="px-4 pb-4 text-sm text-zinc-600 space-y-1">
          {children}
        </CardContent>
      </Card>
    );

  // Narrow through the Zod enums — same path the edit steps use — so
  // the review screen matches what the server will accept verbatim.
  const fundingSource = narrowFundingSource(initialData.fundingSource);
  const inviteRole = narrowSelfServiceRole(initialData.inviteRole);

  return (
    <div className="space-y-4">
      <Section title="Organisation info" stepKey="org-info">
        <p>
          <strong>Name:</strong> {initialData.name || "—"}
        </p>
        <p>
          <strong>Email:</strong> {initialData.billingEmail || "—"}
        </p>
        <div className="flex items-center gap-1">
          <strong>Capability:</strong>{" "}
          <Badge
            variant="secondary"
            className={CAPABILITY_BADGE_CLASS[capability]}
          >
            {CAPABILITY_LABEL[capability]}
          </Badge>
        </div>
        {initialData.description && (
          <p>
            <strong>Description:</strong> {initialData.description}
          </p>
        )}
        {initialData.industry && (
          <p>
            <strong>Industry:</strong> {initialData.industry}
          </p>
        )}
        {initialData.sizeBucket && (
          <p>
            <strong>Size:</strong> {orgSizeBucketLabel(initialData.sizeBucket)}
          </p>
        )}
        {initialData.website && (
          <p>
            <strong>Website:</strong> {initialData.website}
          </p>
        )}
      </Section>

      {canSponsor && (
        <Section title="Billing" stepKey="billing">
          <div className="flex items-center gap-2">
            <strong>Funding:</strong>{" "}
            <Badge
              variant="secondary"
              className={FUNDING_SOURCE_BADGE_CLASS[fundingSource]}
            >
              {FUNDING_SOURCE_LABEL[fundingSource]}
            </Badge>
          </div>
          {initialData.gstStateCode && (
            <p>
              <strong>GST state:</strong>{" "}
              {STATE_NUMERIC_TO_NAME[initialData.gstStateCode] ??
                initialData.gstStateCode}
            </p>
          )}
          {addressBody && (
            <p>
              <strong>Registered address:</strong>{" "}
              {[
                addressBody.registeredAddressLine1,
                addressBody.registeredAddressLine2,
                addressBody.registeredCity,
                addressBody.registeredPostalCode,
              ]
                .filter(Boolean)
                .join(", ")}
            </p>
          )}
        </Section>
      )}

      {canHost && (
        <Section title="Revenue Rates" stepKey="revenue-rates">
          <p>
            <strong>Platform:</strong>{" "}
            {((initialData.platformBps ?? 1000) / 100).toFixed(2)}%
          </p>
          <p>
            <strong>Organisation:</strong>{" "}
            {((initialData.orgBps ?? 1000) / 100).toFixed(2)}%
          </p>
          <p>
            <strong>Expert:</strong>{" "}
            {((initialData.expertBps ?? 8000) / 100).toFixed(2)}%
          </p>
          <p className="text-xs text-zinc-500 mt-2">
            This split is not saved at launch. Set it under Payouts, Rate cards
            &amp; routing once a platform admin approves your organisation.
            Until you do, the standard split of 10% platform, 10% organisation
            and 80% expert applies.
          </p>
        </Section>
      )}

      <Section title="Team Invitations" stepKey="invite-team">
        {emails.length > 0 ? (
          <div className="flex flex-wrap gap-1">
            {emails.map((e) => (
              <Badge key={e} variant="outline" className="text-xs">
                {e}
              </Badge>
            ))}
            <p className="text-xs text-zinc-500 mt-1">
              Role: {MEMBER_ROLE_LABEL[inviteRole]}
            </p>
          </div>
        ) : (
          <span>No invitations — you can invite members later</span>
        )}
      </Section>

      {inviteResults && (
        <Card>
          <CardContent className="py-3 px-4 space-y-1">
            {inviteResults.map((r) => (
              <div key={r.email} className="flex items-center gap-2 text-sm">
                {r.ok ? (
                  <Check className="h-4 w-4 text-emerald-500" />
                ) : (
                  <X className="h-4 w-4 text-red-500" />
                )}
                <span>{r.email}</span>
                {r.error && (
                  <span className="text-xs text-red-500">{r.error}</span>
                )}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {error && <p className="text-sm text-red-600">{error}</p>}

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
