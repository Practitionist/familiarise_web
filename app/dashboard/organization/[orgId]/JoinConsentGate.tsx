"use client";

import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { FieldError } from "@/components/ui/field-error";
import { useSession } from "@/lib/auth-client";
import { dataConsentHref } from "@/lib/dashboard/account-href";
import { LeaveOrganization } from "./LeaveOrganization";
import {
  PURPOSE_CODES,
  PURPOSE_CODE_META,
  SIGNUP_PURPOSES,
  normalizePurposeCode,
} from "@/lib/compliance/purpose-codes";

/** The purposes onboarding grants. A company sign-in adds a member without
 * asking for them, so this step does. */
const JOIN_PURPOSES = SIGNUP_PURPOSES;

const ownConsent = z.object({
  data: z.array(
    z.object({
      purposeCodes: z.array(z.string()),
      withdrawnAt: z.string().nullable(),
    }),
  ),
  joinedAt: z.string().optional(),
});

/**
 * Whether the member still has to agree: they never did, or they had withdrawn
 * before they joined. Someone who withdrew since then has decided and is left
 * alone; Account › Data consent is where they change their mind.
 */
function mustAsk({ data, joinedAt }: z.infer<typeof ownConsent>): boolean {
  const core = data.filter((a) =>
    a.purposeCodes.some(
      (c) => normalizePurposeCode(c) === PURPOSE_CODES.PRIMARY_PROCESSING,
    ),
  );
  return core.every(
    (a) =>
      a.withdrawnAt !== null &&
      joinedAt !== undefined &&
      Date.parse(a.withdrawnAt) < Date.parse(joinedAt),
  );
}

/**
 * The consent step of a member whom a company sign-in added. Joining stays
 * automatic, because the employer vouches for the person; the dashboard waits.
 */
export function JoinConsentGate({
  orgId,
  orgName,
}: Readonly<{ orgId: string; orgName: string }>) {
  const { data: session } = useSession();
  const userId = session?.user?.id;
  const queryClient = useQueryClient();
  const queryKey = ["org-join-consent", orgId, userId];

  const { data: due } = useQuery({
    queryKey,
    queryFn: async () => {
      // Always the viewer's own records: an operator holding consent.read
      // would otherwise read every member's artifacts.
      const qs = new URLSearchParams({ userId: userId ?? "", limit: "200" });
      const res = await fetch(`/api/organizations/${orgId}/consent?${qs}`);
      // Fail open: a failed read must not lock anyone out of the dashboard.
      if (!res.ok) return false;
      const own = ownConsent.safeParse(await res.json());
      return own.success && mustAsk(own.data);
    },
    enabled: !!userId,
    staleTime: Infinity,
  });

  const grant = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/organizations/${orgId}/consent`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          purposeCodes: JOIN_PURPOSES,
          language: "en-IN",
        }),
      });
      if (!res.ok) throw new Error("We couldn't save your consent. Try again.");
    },
    onSuccess: () => {
      queryClient.setQueryData(queryKey, false);
      void queryClient.invalidateQueries({ queryKey: ["account-org-consent"] });
    },
  });

  const reviewHref = session?.user ? dataConsentHref(session.user) : null;

  return (
    <AlertDialog open={due === true}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Before you start with {orgName}</AlertDialogTitle>
          <AlertDialogDescription>
            You are now a member of {orgName}. To use Familiarise with it, we
            need your consent to use your information for these purposes. You
            can withdraw it at any time in Account › Data consent.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul className="space-y-2 text-sm">
          {JOIN_PURPOSES.map((code) => (
            <li key={code}>
              <p className="font-medium text-foreground">
                {PURPOSE_CODE_META[code].label}
              </p>
              <p className="text-muted-foreground">
                {PURPOSE_CODE_META[code].description}
              </p>
            </li>
          ))}
        </ul>
        <FieldError message={grant.error?.message ?? null} />
        <AlertDialogFooter>
          {reviewHref && (
            <Button variant="outline" asChild>
              <Link href={reviewHref}>Review each purpose</Link>
            </Button>
          )}
          <Button onClick={() => grant.mutate()} disabled={grant.isPending}>
            {grant.isPending ? "Saving…" : "I agree"}
          </Button>
        </AlertDialogFooter>
        <LeaveOrganization
          orgId={orgId}
          name={orgName}
          note={`If you don't agree, you can leave. Until you agree, ${orgName} can't book sessions for you.`}
        />
      </AlertDialogContent>
    </AlertDialog>
  );
}
