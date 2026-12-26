"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation, useQuery } from "@tanstack/react-query";
import { z } from "zod";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { GO_FALLBACK, goHref } from "@/lib/dashboard/go";
import {
  PERSONAL_FREEZE_URL,
  orgFreezeUrl,
  parseFreezeTarget,
} from "@/lib/dashboard/payout-freeze-target";

const SUPPORT_HREF = goHref("auto", "support");

// GET /api/organizations/[orgId] answers any member; both its full and its
// suspended-member shapes carry the name.
const orgReadSchema = z.object({
  organization: z.object({ name: z.string() }),
});

async function readOrgName(orgId: string): Promise<string> {
  const res = await fetch(`/api/organizations/${orgId}`);
  if (!res.ok) throw new Error("Couldn't load the organization.");
  return orgReadSchema.parse(await res.json()).organization.name;
}

/** The "this wasn't me" link lands here; rendering freezes nothing, the button does. */
export default function FreezePayoutsPage() {
  const target = parseFreezeTarget(useSearchParams().get("org"));
  if (target.kind === "invalid") return <DamagedLink />;
  if (target.kind === "org") return <OrgFreeze orgId={target.orgId} />;
  return (
    <FreezeShell
      title="Freeze your personal payouts?"
      description={
        <>
          The details of your personal expert payout account were added or
          changed. If this wasn&apos;t you, freeze payouts so no money is sent
          until support has checked the account.
        </>
      }
    >
      <FreezeControls
        url={PERSONAL_FREEZE_URL}
        ready
        returnHref={goHref("auto", "earnings")}
        returnLabel="Back to your earnings"
      />
    </FreezeShell>
  );
}

function FreezeShell({
  title,
  description,
  children,
}: Readonly<{ title: string; description: ReactNode; children: ReactNode }>) {
  return (
    <div className="mx-auto max-w-lg p-6">
      <Card>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          <CardDescription>{description}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">{children}</CardContent>
      </Card>
    </div>
  );
}

function LinkButton({
  href,
  children,
}: Readonly<{ href: string; children: ReactNode }>) {
  return (
    <Button asChild variant="outline" size="sm">
      <Link href={href}>{children}</Link>
    </Button>
  );
}

function DamagedLink() {
  return (
    <FreezeShell
      title="This freeze link looks damaged"
      description="The link looks damaged or incomplete, so we can't tell which payout account it is for. Nothing has been frozen. Open the link from the email again, or contact support and we will freeze the account for you."
    >
      <div className="flex flex-wrap gap-2">
        <LinkButton href={SUPPORT_HREF}>Contact support</LinkButton>
        <LinkButton href={GO_FALLBACK}>Back to your dashboard</LinkButton>
      </div>
    </FreezeShell>
  );
}

function OrgFreeze({ orgId }: Readonly<{ orgId: string }>) {
  const org = useQuery({
    queryKey: ["payout-freeze-org", orgId],
    queryFn: () => readOrgName(orgId),
    retry: false,
  });

  if (org.isError) {
    return (
      <FreezeShell
        title="Freeze organization payouts?"
        description="We couldn't load this organization. You may not have access to this organization's payouts from this account. Sign in with the account the email was sent to, try again, or contact support."
      >
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => org.refetch()}>
            Retry
          </Button>
          <LinkButton href={SUPPORT_HREF}>Contact support</LinkButton>
        </div>
      </FreezeShell>
    );
  }

  const name = org.data ?? "this organization";
  return (
    <FreezeShell
      title={`Freeze payouts for ${name}?`}
      description={
        <>
          The payout account details for {name} were added or changed. If this
          wasn&apos;t you, freeze payouts so no money is sent until support has
          checked the account.
        </>
      }
    >
      <FreezeControls
        url={orgFreezeUrl(orgId)}
        ready={org.isSuccess}
        returnHref={`/dashboard/organization/${orgId}/payouts`}
        returnLabel="Back to organization payouts"
      />
    </FreezeShell>
  );
}

/** Posts only to `url`; the button stays disabled until `ready`. */
function FreezeControls({
  url,
  ready,
  returnHref,
  returnLabel,
}: Readonly<{
  url: string;
  ready: boolean;
  returnHref: string;
  returnLabel: string;
}>) {
  const [done, setDone] = useState(false);
  const freeze = useMutation({
    mutationFn: async () => {
      const res = await fetchWithIdentity(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      if (!res.ok) throw new Error("Payouts were not frozen.");
    },
    onSuccess: () => setDone(true),
  });

  if (done) {
    return (
      <>
        <p className="text-sm">
          Payouts are frozen. Contact support to lift the freeze.
        </p>
        <div className="flex flex-wrap gap-2">
          <LinkButton href={SUPPORT_HREF}>Contact support</LinkButton>
          <LinkButton href={returnHref}>{returnLabel}</LinkButton>
        </div>
      </>
    );
  }

  return (
    <>
      <Button
        variant="destructive"
        disabled={!ready || freeze.isPending}
        onClick={() => freeze.mutate()}
      >
        Freeze payouts
      </Button>
      {freeze.isError && (
        <p className="text-sm text-destructive">
          {freeze.error.message} Try again or contact support.
        </p>
      )}
    </>
  );
}
