"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { fetchWithIdentity } from "@/lib/auth/identity-header";
import { goHref } from "@/lib/dashboard/go";
import {
  PERSONAL_FREEZE_URL,
  parseFreezeTarget,
} from "@/lib/dashboard/payout-freeze-target";
import { IncompleteLink, StopOrgPayouts } from "./StopOrgPayouts";

const SUPPORT_HREF = goHref("auto", "support");

/** The "this wasn't me" link lands here; rendering freezes nothing, the button does. */
export default function FreezePayoutsPage() {
  const target = parseFreezeTarget(useSearchParams().get("org"));
  if (target.kind === "invalid") return <IncompleteLink />;
  if (target.kind === "org") return <StopOrgPayouts orgId={target.orgId} />;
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

/** Posts only to `url`. */
function FreezeControls({
  url,
  returnHref,
  returnLabel,
}: Readonly<{
  url: string;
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
        disabled={freeze.isPending}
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
