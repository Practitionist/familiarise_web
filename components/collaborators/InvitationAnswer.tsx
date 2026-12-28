"use client";

/**
 * Answering an invitation. Accepting is confirmed against the terms on screen
 * and sends them, so terms the host changed in between are shown again instead
 * of being accepted unseen.
 */

import { useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { useToast } from "@/hooks/use-toast";
import {
  CollaborationRefusal,
  describeRefusal,
  useRespondToInvitation,
} from "@/hooks/use-collaborations";
import {
  REINVITE_COOLDOWN_DAYS,
  bpsToPercent,
} from "@/lib/collaborators/rules";
import type { SeenTerms } from "@/schemas/collaborators";
import type { CollaborationWithPlan } from "./types";

const sameTerms = (a: SeenTerms, b: SeenTerms) =>
  a.role === b.role && a.sharePercent === b.sharePercent;

/** The terms a refused accept carried, beside the terms on screen they replaced. */
interface ChangedTerms {
  terms: SeenTerms;
  replaced: SeenTerms;
}

/** The invitation's terms as they stand, and whether an accept found them changed. */
export function useInvitationTerms(collab: CollaborationWithPlan) {
  const [changed, setChanged] = useState<ChangedTerms | null>(null);
  const listed: SeenTerms = {
    role: collab.role,
    sharePercent: bpsToPercent(collab.revenueShareBps),
  };
  // Once the list itself has reloaded, it is the newer word on the terms.
  const terms =
    changed && sameTerms(changed.replaced, listed) ? changed.terms : listed;
  return { terms, changed: changed !== null, setChanged };
}

export function InvitationAnswer({
  collab,
  terms,
  onTermsChanged,
  accept,
  decline,
  children,
}: Readonly<{
  collab: CollaborationWithPlan;
  terms: SeenTerms;
  onTermsChanged: (changed: ChangedTerms) => void;
  /** The buttons that open each confirmation. */
  accept: ReactNode;
  decline: ReactNode;
  /** The terms in full, repeated in the confirmation. */
  children: ReactNode;
}>) {
  const respond = useRespondToInvitation();
  const { toast } = useToast();
  return (
    <>
      <ConfirmDialog
        trigger={accept}
        title="Accept this invitation?"
        description={`You are joining “${collab.planTitle}” on these terms.`}
        confirmLabel="Accept and join"
        cancelLabel="Not now"
        onConfirm={async () => {
          try {
            await respond.mutateAsync({
              collaboratorId: collab.id,
              response: "ACCEPTED",
              seenTerms: terms,
            });
            toast({
              title: "You have joined the team",
              description: `“${collab.planTitle}” is now among the plans you help deliver.`,
            });
          } catch (error) {
            if (!(error instanceof CollaborationRefusal)) throw error;
            if (error.code === "TERMS_CHANGED" && error.detail.terms) {
              onTermsChanged({ terms: error.detail.terms, replaced: terms });
            }
            throw new Error(describeRefusal(error).sentence);
          }
        }}
      >
        {children}
      </ConfirmDialog>
      <ConfirmDialog
        trigger={decline}
        title="Decline this invitation?"
        description={`The host is told you declined. “${collab.planTitle}” cannot invite you again for ${REINVITE_COOLDOWN_DAYS} days.`}
        confirmLabel="Decline"
        cancelLabel="Not now"
        tone="destructive"
        onConfirm={async () => {
          try {
            await respond.mutateAsync({
              collaboratorId: collab.id,
              response: "DECLINED",
            });
            toast({ title: "Invitation declined" });
          } catch (error) {
            if (!(error instanceof CollaborationRefusal)) throw error;
            throw new Error(describeRefusal(error).sentence);
          }
        }}
      />
    </>
  );
}
