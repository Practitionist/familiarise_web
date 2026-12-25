"use client";

import { useEffect } from "react";
import { Download } from "lucide-react";
import { z } from "zod";
import {
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { DATA_CONSENT_ANCHOR } from "@/lib/dashboard/account-href";
import {
  OFFERED_PURPOSE_CODES,
  PURPOSE_CODE_META,
  SIGNUP_PURPOSES,
  normalizePurposeCode,
  type PurposeCode,
} from "@/lib/compliance/purpose-codes";

const OrgMembershipsSchema = z.object({
  data: z.array(
    z.object({
      organizationId: z.string(),
      orgName: z.string(),
      orgStatus: z.string(),
    }),
  ),
});
type OrgMembership = z.infer<typeof OrgMembershipsSchema>["data"][number];

interface Artifact {
  purposeCodes: string[];
  withdrawnAt: string | null;
  auditRetainedUntil: string;
}

interface PersonalConsentResponse {
  data: Artifact[];
}

const OPTIONAL_PERSONAL_PURPOSES: readonly PurposeCode[] = [
  "MARKETING_COMMS",
] as const;

/** An operator's record that you asked this org to stop (#1527 decision 5). */
interface WithdrawalRequest {
  id: string;
  purposeCode: PurposeCode;
  reason: string | null;
}

interface OrgConsent {
  data: Artifact[];
  withdrawalRequests?: WithdrawalRequest[];
}

/** Same predicate as checkConsent: live, not withdrawn, carrying the purpose. */
function grantedPurposes(artifacts: Artifact[]): Set<PurposeCode> {
  const now = Date.now();
  const granted = new Set<PurposeCode>();
  for (const a of artifacts) {
    if (a.withdrawnAt || Date.parse(a.auditRetainedUntil) <= now) continue;
    for (const raw of a.purposeCodes) {
      const code = normalizePurposeCode(raw);
      if (code) granted.add(code);
    }
  }
  return granted;
}

const CONSENT_KEY = "account-org-consent";
const PERSONAL_CONSENT_KEY = "account-personal-consent";

/**
 * #1527 3c — Personal platform consent (Familiarise Two-Tier DPDP Consent +
 * §11 self-serve JSON data export) for every user, plus per-organisation
 * consent when the user belongs to one or more enterprise organisations.
 */
export function ConsentSection({
  bare = false,
  onCloseAccount,
}: Readonly<{
  /** Inside a settings row that already names it: no card and no title. */
  bare?: boolean;
  /** Opens the account deletion that sits elsewhere on the page. */
  onCloseAccount?: () => void;
}>) {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const personalConsent = useQuery<PersonalConsentResponse>({
    queryKey: [PERSONAL_CONSENT_KEY],
    queryFn: async () => {
      const res = await fetch("/api/user/privacy/consent");
      if (!res.ok) throw new Error("Couldn't load your platform consent");
      return (await res.json()) as PersonalConsentResponse;
    },
    enabled: !!userId,
  });

  const personalChange = useMutation({
    mutationFn: async (vars: { purposeCode: PurposeCode; grant: boolean }) => {
      const res = vars.grant
        ? await fetch("/api/user/privacy/consent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              purposeCodes: [vars.purposeCode],
              language: "en-IN",
            }),
          })
        : await fetch(
            `/api/user/privacy/consent?${new URLSearchParams({ purposeCode: vars.purposeCode })}`,
            { method: "DELETE" },
          );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? "Please try again.");
      }
    },
    onSuccess: async (_data, vars) => {
      await queryClient.invalidateQueries({ queryKey: [PERSONAL_CONSENT_KEY] });
      toast({ title: vars.grant ? "Consent given" : "Consent withdrawn" });
    },
    onError: (error) => {
      toast({
        title: "Couldn't update your consent",
        description: error.message,
        variant: "destructive",
      });
    },
  });

  const memberships = useQuery<OrgMembership[]>({
    queryKey: ["account-org-memberships"],
    queryFn: async () => {
      const res = await fetch("/api/user/org-memberships");
      if (!res.ok) throw new Error("Couldn't load your organisations");
      return OrgMembershipsSchema.parse(await res.json()).data;
    },
    enabled: !!userId,
  });
  // The consent route refuses a deactivated organisation; only an active one can be given consent.
  const orgs = (memberships.data ?? []).filter(
    (m) => m.orgStatus !== "DEACTIVATED",
  );
  const deactivatedOrgNames = (memberships.data ?? [])
    .filter((m) => m.orgStatus === "DEACTIVATED")
    .map((m) => m.orgName);

  const consents = useQueries({
    queries: orgs.map((org) => ({
      queryKey: [CONSENT_KEY, org.organizationId],
      queryFn: async () => {
        const qs = new URLSearchParams({ userId: userId ?? "", limit: "200" });
        const res = await fetch(
          `/api/organizations/${org.organizationId}/consent?${qs}`,
        );
        if (!res.ok) throw new Error("Couldn't load your consent");
        return (await res.json()) as OrgConsent;
      },
      enabled: !!userId,
    })),
  });

  // The section loads after the page, so an anchored link lands short of it.
  const ready = memberships.isSuccess || personalConsent.isSuccess;
  useEffect(() => {
    if (ready && window.location.hash === `#${DATA_CONSENT_ANCHOR}`) {
      document.getElementById(DATA_CONSENT_ANCHOR)?.scrollIntoView();
    }
  }, [ready]);

  const change = useMutation({
    mutationFn: async (vars: {
      orgId: string;
      purposeCode: PurposeCode;
      grant: boolean;
    }) => {
      const base = `/api/organizations/${vars.orgId}/consent`;
      const res = vars.grant
        ? await fetch(base, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              purposeCodes: [vars.purposeCode],
              language: "en-IN",
            }),
          })
        : await fetch(
            `${base}?${new URLSearchParams({ userId: userId ?? "", purposeCode: vars.purposeCode })}`,
            { method: "DELETE" },
          );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
        };
        throw new Error(body.error ?? "Please try again.");
      }
    },
    onSuccess: async (_data, vars) => {
      // Consent is checked per person, not per organisation, so every row moves.
      await queryClient.invalidateQueries({ queryKey: [CONSENT_KEY] });
      toast({ title: vars.grant ? "Consent given" : "Consent withdrawn" });
    },
  });

  const personalGranted = grantedPurposes(personalConsent.data?.data ?? []);

  return (
    <Section
      id={bare ? undefined : DATA_CONSENT_ANCHOR}
      title={bare ? undefined : "Data consent & privacy rights"}
      description="Choose what we may use your information for, download a copy of your data and see who we share it with, or withdraw your consent and close your account."
      variant={bare ? "plain" : "card"}
    >
      <div className="space-y-6">
        {/* Data export and account-closing action bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 p-3.5">
          <div className="space-y-0.5">
            <p className="text-sm font-medium text-foreground">
              Your personal data and who we share it with
            </p>
            <p className="text-xs text-muted-foreground">
              Download your profile, bookings, payments and consent history,
              plus the companies that handle your data for us (Razorpay,
              GetStream, Novu, Resend and Sentry), as a JSON file.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              className="h-10"
              variant="outline"
              asChild
              data-testid="download-personal-data-btn"
            >
              <a href="/api/user/privacy/export" download>
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Download my data (JSON)
              </a>
            </Button>
            <Button
              variant="ghost"
              className="h-10 whitespace-normal text-red-700 hover:text-red-700"
              onClick={
                onCloseAccount ??
                (() =>
                  document
                    .getElementById("delete-account")
                    ?.scrollIntoView({ behavior: "smooth" }))
              }
            >
              Withdraw consent &amp; close account
            </Button>
          </div>
        </div>

        {/* Personal Platform Consent (Familiarise) */}
        <div className="space-y-2">
          <h3 className="text-sm font-medium text-foreground">
            Familiarise platform consent
          </h3>
          <p className="text-xs text-muted-foreground">
            The required purposes below are needed while your account is open.
            They include keeping the platform secure. Error reports are sent
            without your account details, and email addresses in them are
            removed. You can turn optional purposes on or off anytime without
            affecting your bookings.
          </p>
          <ul className="divide-y divide-border">
            {SIGNUP_PURPOSES.map((code) => {
              const meta = PURPOSE_CODE_META[code];
              return (
                <li
                  key={code}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="text-sm font-medium text-foreground">
                      {meta.label}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {meta.description}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <StatusBadge label="Required" tone="success" />
                  </div>
                </li>
              );
            })}
            {OPTIONAL_PERSONAL_PURPOSES.map((code) => {
              const meta = PURPOSE_CODE_META[code];
              const isGranted = personalGranted.has(code);
              const busy =
                personalChange.isPending &&
                personalChange.variables?.purposeCode === code;
              return (
                <li
                  key={code}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <p className="text-sm font-medium text-foreground">
                      {meta.label}
                    </p>
                    <p className="text-sm text-muted-foreground">
                      {meta.description}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <StatusBadge
                      label={isGranted ? "Given" : "Not given"}
                      tone={isGranted ? "success" : "neutral"}
                    />
                    <Button
                      className="h-10"
                      variant="outline"
                      disabled={personalConsent.isLoading || busy}
                      onClick={() =>
                        personalChange.mutate({
                          purposeCode: code,
                          grant: !isGranted,
                        })
                      }
                    >
                      {isGranted ? "Withdraw" : "Give consent"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Enterprise Organisation Consents */}
        {memberships.isError && (
          <p className="text-sm text-muted-foreground">
            We couldn&apos;t load your organisations. Refresh to try again.
          </p>
        )}
        {deactivatedOrgNames.length > 0 && (
          <p className="text-xs text-muted-foreground">
            {deactivatedOrgNames.join(", ")}{" "}
            {deactivatedOrgNames.length === 1 ? "has" : "have"} been
            deactivated, so there is no consent to give or withdraw there.
          </p>
        )}
        {orgs.map((org, i) => {
          const query = consents[i];
          const canGive = org.orgStatus === "ACTIVE";
          const granted = grantedPurposes(query?.data?.data ?? []);
          const requests = new Map(
            (query?.data?.withdrawalRequests ?? []).map((r) => [
              r.purposeCode,
              r,
            ]),
          );
          return (
            <div key={org.organizationId} className="space-y-2">
              <h3 className="text-sm font-medium text-foreground">
                {org.orgName}
              </h3>
              {!canGive && (
                <p className="text-xs text-muted-foreground">
                  {org.orgName} is not active, so you can withdraw a consent
                  here but not give one.
                </p>
              )}
              {query?.isError ? (
                <p className="text-sm text-muted-foreground">
                  We couldn&apos;t load your consent for this organisation.
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {OFFERED_PURPOSE_CODES.map((code) => {
                    const meta = PURPOSE_CODE_META[code];
                    const isGranted = granted.has(code);
                    const request = isGranted ? requests.get(code) : undefined;
                    const busy =
                      change.isPending &&
                      change.variables?.orgId === org.organizationId &&
                      change.variables.purposeCode === code;
                    return (
                      <li
                        key={code}
                        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                      >
                        <div className="min-w-0 flex-1 basis-56">
                          <p className="text-sm font-medium text-foreground">
                            {meta.label}
                          </p>
                          <p className="text-sm text-muted-foreground">
                            {meta.description}
                          </p>
                          {request && (
                            <p className="mt-1 text-sm text-amber-700 dark:text-amber-400">
                              {org.orgName} asked you to review your consent for{" "}
                              {meta.label.toLowerCase()}.
                              {request.reason && ` “${request.reason}”`} Only
                              you can withdraw it.
                            </p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-3">
                          <StatusBadge
                            label={isGranted ? "Given" : "Not given"}
                            tone={isGranted ? "success" : "neutral"}
                          />
                          {isGranted ? (
                            <ConfirmDialog
                              trigger={
                                <Button
                                  className="h-10"
                                  variant="outline"
                                  disabled={query?.isLoading || busy}
                                >
                                  Withdraw
                                </Button>
                              }
                              title={`Withdraw consent for ${meta.label.toLowerCase()}?`}
                              description="Every organisation you belong to stops relying on it until you give it again."
                              confirmLabel="Withdraw"
                              tone="destructive"
                              onConfirm={() =>
                                change.mutateAsync({
                                  orgId: org.organizationId,
                                  purposeCode: code,
                                  grant: false,
                                })
                              }
                            />
                          ) : (
                            canGive && (
                              <Button
                                className="h-10"
                                variant="outline"
                                disabled={query?.isLoading || busy}
                                onClick={() =>
                                  change.mutate(
                                    {
                                      orgId: org.organizationId,
                                      purposeCode: code,
                                      grant: true,
                                    },
                                    {
                                      // Withdraw errors show in its dialog.
                                      onError: (error) =>
                                        toast({
                                          title: "Couldn't give your consent",
                                          description: error.message,
                                          variant: "destructive",
                                        }),
                                    },
                                  )
                                }
                              >
                                Give consent
                              </Button>
                            )
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          );
        })}
      </div>
    </Section>
  );
}
