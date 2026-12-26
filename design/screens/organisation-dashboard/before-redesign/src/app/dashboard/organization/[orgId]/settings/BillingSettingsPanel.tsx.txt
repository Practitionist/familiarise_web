"use client";

/**
 * Billing settings — the two fields that are squarely finance's.
 *
 * The server has always allowed this: `BILLING_ADMIN_FIELDS` in
 * `app/api/organizations/[orgId]/route.ts` is exactly
 * `{ billingEmail, paymentTermsDays }`, and the PATCH field-level gate admits
 * BILLING_ADMIN for them. The UI never caught up. Both fields lived only on the
 * General panel, which is gated on `settings.manage` — GOVERNANCE, so OWNER and
 * MAINTAINER — and the disabled-state comments there pointed at "the billing
 * page", an affordance that was never built. The result was a finance role
 * holding `billing.manage` that could not edit the billing email.
 *
 * A separate tab rather than opening General to BILLING_ADMIN: General also
 * carries the org's name, slug, public listing, branding and tax identity, and
 * making it conditional in two directions leaves the next field someone adds
 * one oversight away from being editable by the wrong role. Here the gate is
 * the surface.
 *
 * #1527 — this is the only place they are edited now ("Billing contacts");
 * General no longer repeats them.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";

import { useOrgRole, useRequireOrgAccess } from "../useOrgRole";
import {
  RegisteredAddressCard,
  type RegisteredAddressTaxInfo,
} from "./RegisteredAddressCard";

interface BillingSettingsResponse {
  profile: {
    billingEmail: string | null;
    paymentTermsDays: number;
    version: number;
    dataResidencyRegion: string;
    taxInfo: RegisteredAddressTaxInfo | null;
  };
  billingAccount?: { fundingSource?: string | null } | null;
}

async function fetchSettings(orgId: string): Promise<BillingSettingsResponse> {
  const res = await fetch(`/api/organizations/${orgId}/settings`);
  if (!res.ok) throw new Error("Failed to load settings");
  return res.json();
}

export function BillingSettingsPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "billing.manage",
  });
  const { can } = useOrgRole(orgId);
  const queryClient = useQueryClient();

  const { data, isLoading, isError } = useQuery({
    queryKey: ["org-settings", orgId],
    queryFn: () => fetchSettings(orgId),
    enabled: allowed,
  });

  const [billingEmail, setBillingEmail] = useState("");
  const [paymentTermsDays, setPaymentTermsDays] = useState("60");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  // Keyed on the stored values, so an address save that refetches the profile keeps unsaved edits here.
  const storedEmail = data?.profile.billingEmail;
  const storedTerms = data?.profile.paymentTermsDays;
  useEffect(() => {
    if (storedTerms === undefined) return;
    setBillingEmail(storedEmail ?? "");
    setPaymentTermsDays(String(storedTerms));
  }, [storedEmail, storedTerms]);

  const mutation = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${orgId}/settings`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          billingEmail: billingEmail.trim() || null,
          paymentTermsDays: parseInt(paymentTermsDays, 10),
          // Optimistic lock — the server CASes on this and 409s a stale tab,
          // which matters here because General edits the same row.
          ...(data && { expectedVersion: data.profile.version }),
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(body?.error || "Failed to update billing settings");
      }
      return body;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["org-settings", orgId] });
      setError(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    },
    onError: (err: Error) => {
      setError(err.message);
      setSaved(false);
    },
  });

  if (!allowed) return null;
  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Loading…</p>;
  }
  if (isError || !data) {
    return (
      <Alert variant="destructive">
        <AlertDescription>
          Couldn&apos;t load billing settings. This is a loading problem, not a
          permissions one — refresh to try again.
        </AlertDescription>
      </Alert>
    );
  }

  const termsApply =
    data.billingAccount?.fundingSource !== "WALLET" &&
    data.billingAccount?.fundingSource !== "LICENSE";

  return (
    <div className="max-w-xl space-y-6">
      <Card>
        <CardHeader className="pb-3">
          <CardTitle className="text-base">
            Invoices, purchase orders &amp; spend limits
          </CardTitle>
          <CardDescription>
            Manage wallet balance, tax invoices, purchase orders, member spend
            caps, and payment disputes from the organization Billing workspace.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild variant="outline" size="sm">
            <Link href={`/dashboard/organization/${orgId}/billing`}>
              Open Billing
            </Link>
          </Button>
        </CardContent>
      </Card>

      <RegisteredAddressCard
        orgId={orgId}
        taxInfo={data.profile.taxInfo}
        billedInIndia={data.profile.dataResidencyRegion === "IN"}
        version={data.profile.version}
        canEdit={can("settings.ownerFields")}
      />

      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {saved && (
        <Alert>
          <AlertDescription>Billing settings saved.</AlertDescription>
        </Alert>
      )}

      <div className="space-y-2">
        <Label htmlFor="billing-settings-email">Billing email</Label>
        <Input
          id="billing-settings-email"
          type="email"
          value={billingEmail}
          onChange={(e) => setBillingEmail(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          Where invoices and overdue-payment reminders are sent.
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="billing-settings-terms">Payment terms (days)</Label>
        <Input
          id="billing-settings-terms"
          type="number"
          min="1"
          max="120"
          value={paymentTermsDays}
          onChange={(e) => setPaymentTermsDays(e.target.value)}
        />
        <p className="text-xs text-muted-foreground">
          {termsApply
            ? "Applies to invoices raised against this organization."
            : "This organization pre-funds or pays a flat fee, so invoice terms do not currently apply."}
        </p>
      </div>

      <Button
        onClick={() => mutation.mutate()}
        disabled={mutation.isPending || !paymentTermsDays.trim()}
      >
        {mutation.isPending ? "Saving…" : "Save billing settings"}
      </Button>
    </div>
  );
}
