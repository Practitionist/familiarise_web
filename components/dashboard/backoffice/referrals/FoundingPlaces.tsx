"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import {
  Facts,
  plural,
} from "@/components/dashboard/backoffice/money/money-parts";
import { useDoor } from "@/components/dashboard/backoffice/money/ops-door";
import {
  UserSearchCombobox,
  type FoundUser,
} from "@/components/dashboard/backoffice/support/UserSearchCombobox";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { readListBody } from "@/lib/backoffice/money-list-schemas";
import { OperatorTime } from "@/lib/time/operator-time";

import {
  foundingPlacesSchema,
  WAIVERS_QUERY_KEY,
  type FoundingPlaces as Places,
} from "./referral-shared";

const FOUNDING = "/api/admin/referrals/founding-waivers";
const DAY_MS = 24 * 60 * 60 * 1000;

/** Admin only: gives one approved expert a founding place, at the sessions and days the programme sets. */
function GivePlaceDialog({
  places,
  sessions,
  days,
  onClose,
}: Readonly<{
  places: Places;
  sessions: number;
  days: number;
  onClose: () => void;
}>) {
  const door = useDoor([WAIVERS_QUERY_KEY]);
  const [expert, setExpert] = useState<FoundUser | null>(null);
  const [openedAt] = useState(() => Date.now());
  const until = new Date(openedAt + days * DAY_MS);
  return (
    <ConfirmDialog
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title="Give a founding place"
      description="We take no fee on these sessions, so the expert keeps it. It needs no referral, and an expert can have one place."
      confirmLabel={`Give ${plural(sessions, "free session")}`}
      canConfirm={Boolean(expert?.expertProfileId)}
      requireReason={{ placeholder: "For example: agreed when they joined" }}
      onConfirm={async ({ reason }) => {
        await door(
          FOUNDING,
          { expertProfileId: expert?.expertProfileId, reason },
          "Founding place given",
        );
      }}
    >
      <div className="space-y-1.5">
        <Label htmlFor="founding-expert">Which expert</Label>
        <UserSearchCombobox
          id="founding-expert"
          only="verified-experts"
          value={expert}
          onChange={setExpert}
        />
      </div>
      <Facts
        items={[
          ["They get", plural(sessions, "free session")],
          [
            "To use until",
            <OperatorTime key="until" value={until} kind="date" />,
          ],
          ["Places left after this", String(places.remaining - 1)],
        ]}
      />
    </ConfirmDialog>
  );
}

/** What a founding place gives now, in one line. */
function placeTerms({ sessionsPerGrant, validityDays }: Places): string {
  if (sessionsPerGrant === null || validityDays === null)
    return "The programme isn’t set up yet, so no place can be given.";
  if (sessionsPerGrant === 0)
    return "The programme gives no free sessions for a place at the moment.";
  return `Each gets ${plural(sessionsPerGrant, "free session")}, to use within ${plural(validityDays, "day")}.`;
}

/** The founding-expert places: how many are given and left, what one gives, and an admin's way to give one. */
export function FoundingPlaces({
  canManage,
  onSeeWho,
}: Readonly<{
  canManage: boolean;
  /** Narrows the list below to the experts who have one. */
  onSeeWho: () => void;
}>) {
  const [giving, setGiving] = useState(false);
  const query = useQuery({
    queryKey: [...WAIVERS_QUERY_KEY, "founding"],
    queryFn: async () =>
      readListBody(
        await fetch(FOUNDING),
        foundingPlacesSchema,
        "The founding places could not be loaded",
      ),
  });
  const places = query.data;
  if (!places) {
    return query.isError ? (
      <Panel title="Founding experts">
        <ErrorState
          title="The founding places could not be loaded"
          onRetry={() => void query.refetch()}
        />
      </Panel>
    ) : (
      <PanelRowsSkeleton rows={1} />
    );
  }
  const { granted, cap, remaining, sessionsPerGrant, validityDays } = places;
  const gives =
    sessionsPerGrant !== null && sessionsPerGrant > 0 && validityDays !== null
      ? { sessions: sessionsPerGrant, days: validityDays }
      : null;
  return (
    <Panel title="Founding experts">
      <PanelRows>
        <PanelRow
          title={
            remaining > 0
              ? `${granted} of ${cap} places given, ${remaining} left`
              : `All ${cap} places are given`
          }
          detail={placeTerms(places)}
          actions={
            <>
              {canManage && gives && remaining > 0 && (
                <Button
                  variant="outline"
                  className="min-h-10"
                  onClick={() => setGiving(true)}
                >
                  Give a place
                </Button>
              )}
              {granted > 0 && (
                <Button variant="ghost" onClick={onSeeWho}>
                  See who has one
                </Button>
              )}
            </>
          }
        />
      </PanelRows>
      {giving && gives && (
        <GivePlaceDialog
          places={places}
          sessions={gives.sessions}
          days={gives.days}
          onClose={() => setGiving(false)}
        />
      )}
    </Panel>
  );
}
