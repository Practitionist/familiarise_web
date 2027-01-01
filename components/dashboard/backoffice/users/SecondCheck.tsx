"use client";

import { z } from "zod";

import { useBackofficeCapability } from "@/components/dashboard/backoffice/BackofficeCapabilityProvider";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { OperatorTime } from "@/lib/time/operator-time";

import { postDoor } from "./post-door";

/** A pending deletion staff opened for somebody, as `staffRequestsShown` describes it. */
export const staffRequestSchema = z.object({
  requestId: z.string(),
  userId: z.string(),
  openedAt: z.string(),
  openedBy: z.string().nullable(),
  openedByYou: z.boolean(),
  reason: z.string().nullable(),
  byCallAlone: z.boolean(),
  mail: z.enum(["sent", "unsent", "unreachable"]),
  startsAt: z.string().nullable(),
  needsAgreement: z.boolean(),
  agreedAt: z.string().nullable(),
});
export type StaffRequest = z.infer<typeof staffRequestSchema>;

const WHY = { label: "Why, without personal details" };
const MAIL: Record<StaffRequest["mail"], string | null> = {
  sent: null,
  unsent:
    "Our email to the account's holder has not left us, so nobody can object yet. The 7 days start when it is sent.",
  unreachable:
    "Our email to the account's holder came back, so they could not be told and could not object.",
};

export const holderNotTold = ({ mail }: StaffRequest) => MAIL[mail];

export const needsColleague = ({ needsAgreement, agreedAt }: StaffRequest) =>
  needsAgreement && !agreedAt;

/** What the second staff member reads before deciding. They were not on the call, and the text says so. */
export function SecondCheckFacts({
  request,
}: Readonly<{ request: StaffRequest }>) {
  const { openedBy, openedAt, reason, byCallAlone, mail, agreedAt } = request;
  return (
    <>
      <span className="block">
        {openedBy ?? "A former colleague"} opened this
        {byCallAlone ? " after a video call" : ""} on{" "}
        <OperatorTime value={openedAt} />
        {reason && <>: “{reason}”</>}
      </span>
      {MAIL[mail] && <span className="block font-medium">{MAIL[mail]}</span>}
      {needsColleague(request) && (
        <span className="block">
          {request.openedByYou
            ? "You opened this, so a colleague has to agree before it can start."
            : "A second person has to agree before it can start. You were not on the call, so check the account itself."}
        </span>
      )}
      {agreedAt && (
        <span className="block">
          A second person agreed on <OperatorTime value={agreedAt} />
        </span>
      )}
    </>
  );
}

/** The second person's two buttons, and an admin's to mail the holder again. */
export function SecondCheckActions({
  request,
  onDone,
}: Readonly<{ request: StaffRequest; onDone: () => Promise<void> | void }>) {
  const { can } = useBackofficeCapability();
  const { requestId, mail, openedByYou } = request;
  const url = `/api/admin/users/${encodeURIComponent(request.userId)}/privacy`;
  const decide =
    (agrees: boolean) =>
    async ({ reason }: { reason?: string }) => {
      await postDoor(`${url}/erasure-agreement`, {
        requestId,
        agrees,
        holderUnreachable: mail === "unreachable",
        reason,
      });
      await onDone();
    };
  const decides =
    needsColleague(request) && !openedByYou && can("erasures.secondCheck");

  return (
    <>
      {mail === "unsent" && can("compliance.manage") && (
        <ConfirmDialog
          trigger={
            <Button variant="outline" className="min-h-10">
              Send the email again
            </Button>
          }
          title="Tell the account's holder again?"
          description="The 7 days start again when the email is sent."
          confirmLabel="Send the email"
          requireReason={WHY}
          onConfirm={async ({ reason }) => {
            await postDoor(`${url}/erasure-warning`, { requestId, reason });
            await onDone();
          }}
        />
      )}
      {decides && mail !== "unsent" && (
        <ConfirmDialog
          trigger={<Button className="min-h-10">Agree</Button>}
          title="Agree to delete this account?"
          description="Deleting can't be undone. Agree only if the account itself fits what your colleague wrote."
          warning={MAIL[mail] ?? undefined}
          confirmLabel="Agree"
          requireReason={WHY}
          onConfirm={decide(true)}
        />
      )}
      {decides && (
        <ConfirmDialog
          trigger={
            <Button variant="outline" className="min-h-10">
              Don&apos;t agree
            </Button>
          }
          title="Refuse this request?"
          description="This ends the request, and the account stays. The person can ask again."
          confirmLabel="End the request"
          requireReason={WHY}
          onConfirm={decide(false)}
        />
      )}
    </>
  );
}
