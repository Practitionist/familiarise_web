"use client";

import { useState } from "react";

import {
  Facts,
  plural,
} from "@/components/dashboard/backoffice/money/money-parts";
import { Choice, TextField } from "@/components/dashboard/form/fields";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  UserSearchCombobox,
  type FoundUser,
} from "@/components/dashboard/backoffice/support/UserSearchCombobox";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Label } from "@/components/ui/label";
import { istDayEnd } from "@/lib/backoffice/list-date-range";
import { formatPerson } from "@/lib/backoffice/person";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  WAIVER_KIND_LABEL,
  WAIVERS_QUERY_KEY,
  type FeeWaiverItem,
} from "./referral-shared";

const WAIVERS_ENDPOINT = "/api/admin/referrals/waivers";
const MOST_SESSIONS = 50;

type GrantableReason = "REFERRED_EXPERT" | "REFERRING_EXPERT";

/** Admin only: gives an expert sessions on which we take no fee, for a referral they have. */
export function GrantFeeWaiverDialog({
  onClose,
}: Readonly<{ onClose: () => void }>) {
  const door = useDoor([WAIVERS_QUERY_KEY]);
  const [expert, setExpert] = useState<FoundUser | null>(null);
  const [kind, setKind] = useState<GrantableReason>("REFERRED_EXPERT");
  const [sessions, setSessions] = useState("3");
  const [until, setUntil] = useState("");

  const count = /^\d+$/.test(sessions.trim()) ? Number(sessions) : 0;
  const countOk = count >= 1 && count <= MOST_SESSIONS;
  // The typed day is an India day, and the grant lasts until that day ends.
  const end = until === "" ? null : istDayEnd(until);
  const untilOk = until === "" || (end !== null && end > new Date());

  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Give an expert free sessions"
      description="We take no fee on these sessions, so the expert keeps it. It only works for an expert who has a referral that counts."
      confirmLabel={
        countOk ? `Give ${plural(count, "free session")}` : "Give them"
      }
      canConfirm={expert !== null && countOk && untilOk}
      requireReason={{ placeholder: "For example: agreed when they joined" }}
      onConfirm={async ({ reason }) => {
        await door(
          WAIVERS_ENDPOINT,
          {
            action: "GRANT",
            expertUserId: expert?.id,
            waiverReason: kind,
            sessionsGranted: count,
            expiresAt: end?.toISOString(),
            reason,
          },
          "Free sessions given",
        );
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="waiver-expert">Which expert</Label>
        <UserSearchCombobox
          id="waiver-expert"
          value={expert}
          onChange={setExpert}
        />
      </div>
      <Choice<GrantableReason>
        hideLegend
        legend="Why they get them"
        value={kind}
        onChange={setKind}
        options={[
          {
            value: "REFERRED_EXPERT",
            title: WAIVER_KIND_LABEL.REFERRED_EXPERT,
          },
          {
            value: "REFERRING_EXPERT",
            title: WAIVER_KIND_LABEL.REFERRING_EXPERT,
          },
        ]}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          id="waiver-sessions"
          label="How many sessions"
          inputMode="numeric"
          value={sessions}
          onChange={setSessions}
          hint="If they still have some from the same referral, this number replaces them."
          problem={countOk ? null : `A number from 1 to ${MOST_SESSIONS}.`}
        />
        <TextField
          id="waiver-expires"
          label="Until which day"
          type="date"
          value={until}
          onChange={setUntil}
          hint="Leave it empty for the programme’s usual time."
          problem={untilOk ? null : "Pick today or a later day."}
        />
      </div>
    </ConfirmDialog>
  );
}

/** Admin only: takes away the free sessions an expert has left. */
export function RevokeFeeWaiverDialog({
  waiver,
  onClose,
}: Readonly<{ waiver: FeeWaiverItem; onClose: () => void }>) {
  const door = useDoor([WAIVERS_QUERY_KEY]);
  const { user } = waiver.expertProfile;
  const left = plural(waiver.sessionsRemaining, "free session");
  return (
    <ConfirmDialog
      open
      wide
      tone="destructive"
      onOpenChange={(open) => !open && onClose()}
      title={`Take away ${left}?`}
      confirmLabel="Take them away"
      requireReason={{ placeholder: "For example: the referral wasn’t real" }}
      warning="We take our normal fee from their next session on. Sessions already paid for stay free."
      onConfirm={async ({ reason }) => {
        await door(
          WAIVERS_ENDPOINT,
          { action: "REVOKE", waiverId: waiver.id, reason },
          "Free sessions taken away",
        );
      }}
    >
      <Facts
        items={[
          ["Expert", formatPerson(user).primary, user.email],
          ["They have left", left],
          ["Until", <OperatorTime key="until" value={waiver.expiresAt} />],
          waiver.reason === "FOUNDING_EXPERT" && [
            "Their founding place",
            "Stays used, and they can’t get another",
          ],
        ]}
      />
    </ConfirmDialog>
  );
}
