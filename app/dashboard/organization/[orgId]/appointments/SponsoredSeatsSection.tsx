import { getViewerZone } from "@/lib/time/viewer-zone-server";
import { zoneClock } from "@/lib/time/zone-clock";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { getOrgSponsoredGroupSeats } from "@/lib/data/org-sponsored-seats";

const SHOWN = 20;

/**
 * #1852 decision 3 — the group sessions this org's members attend elsewhere
 * on this org's money. One row per seat: the member, the session title, the
 * date and whether they attended. Other attendees and the host stay out of
 * view by construction (the read selects nothing else).
 */
export async function SponsoredSeatsSection({
  orgId,
}: Readonly<{ orgId: string }>) {
  const { items, total } = await getOrgSponsoredGroupSeats(orgId, {
    perPage: SHOWN,
  });
  if (total === 0) return null;
  const { date } = zoneClock((await getViewerZone()).zone);

  return (
    <Panel title="Seats you paid for elsewhere" count={total}>
      <PanelRows>
        {items.map((seat) => (
          <PanelRow
            key={seat.id}
            title={seat.sessionTitle}
            detail={[
              seat.member.name
                ? `${seat.member.name} (${seat.member.email})`
                : seat.member.email,
              seat.startsAt ? date(seat.startsAt) : "not scheduled",
              seat.attended ? "attended" : "not attended",
            ].join(" · ")}
          />
        ))}
      </PanelRows>
      {total > SHOWN && (
        <p className="border-t border-border px-4 py-3 text-[13px] text-muted-foreground sm:px-5">
          The latest {SHOWN} of {total} are shown.
        </p>
      )}
    </Panel>
  );
}
