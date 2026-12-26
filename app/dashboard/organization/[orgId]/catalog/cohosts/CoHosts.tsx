"use client";

/** Offerings › Co-hosts: who gives each webinar and class, and inviting someone to help. */
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { hostedPlansOf } from "@/components/collaborators/InvitationsPanel";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SelectField } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Button } from "@/components/ui/button";
import { useMyCollaborations } from "@/hooks/use-collaborations";
import { ShareRow, teamLine, teamShares } from "../../collaborations/ShareRow";
import { TeamDrawer, type TeamPlan } from "../../collaborations/TeamDrawer";
import { FormDialog } from "../../settings/parts";
import { useOrgRole } from "../../useOrgRole";
import { fetchPlans, offeringsKey, type Offering } from "../offerings-api";

/** An offering's team, for the two kinds that can have one. */
function teamOf(o: Offering): TeamPlan[] {
  if (o.kind !== "webinar" && o.kind !== "class") return [];
  return [
    {
      planType: o.kind,
      planId: o.id,
      title: o.title,
      pricePaise: o.pricePaise,
      host: o.expert ?? "the organisation",
    },
  ];
}

function ChoosePlan({
  plans,
  onChoose,
  onClose,
}: Readonly<{
  plans: TeamPlan[];
  onChoose: (plan: TeamPlan) => void;
  onClose: () => void;
}>) {
  const [id, setId] = useState("");
  const chosen = plans.find((p) => p.planId === id);
  return (
    <FormDialog
      title="Invite a co-host"
      description="First, what would they help with?"
      submitLabel="Continue"
      pendingLabel="Opening…"
      isPending={false}
      canSubmit={chosen !== undefined}
      problem={null}
      onSubmit={() => chosen && onChoose(chosen)}
      onClose={onClose}
    >
      <SelectField
        label="Webinar or class"
        placeholder="Choose one"
        value={id}
        onChange={setId}
        options={plans.map((p) => ({ value: p.planId, label: p.title }))}
      />
    </FormDialog>
  );
}

export function CoHosts({ orgId }: Readonly<{ orgId: string }>) {
  const { orgActive } = useOrgRole(orgId);
  // Another page can open one offering's team by its address.
  const linked = useSearchParams().get("plan");
  const teams = useMyCollaborations({ orgScope: orgId, orgView: true });
  const offerings = useQuery({
    queryKey: offeringsKey(orgId),
    queryFn: () => fetchPlans(orgId),
  });
  const [choosing, setChoosing] = useState(false);
  const [picked, setPicked] = useState<TeamPlan | "none" | null>(null);

  const sold = offerings.data ?? [];
  // One that is off sale keeps its team, but isn't offered for an invitation.
  const plans = sold.filter((o) => o.state !== "off-sale").flatMap(teamOf);
  const open =
    picked === null
      ? sold.flatMap(teamOf).find((p) => p.planId === linked)
      : picked !== "none" && picked;

  if (teams.isError) {
    return (
      <ErrorState
        title="We couldn’t load your co-hosts"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void teams.refetch()}
      />
    );
  }
  if (!teams.data) return <PanelRowsSkeleton rows={3} />;
  const hosted = hostedPlansOf(teams.data);
  const invite = orgActive && plans.length > 0 && (
    <Button
      variant="outline"
      className="min-h-10"
      onClick={() => setChoosing(true)}
    >
      Invite a co-host
    </Button>
  );

  return (
    <>
      {offerings.isError && !offerings.data && (
        <Note
          tone="error"
          action={
            <Button
              variant="outline"
              className="min-h-10 bg-background"
              onClick={() => void offerings.refetch()}
            >
              Try again
            </Button>
          }
        >
          We couldn’t load your webinars and classes, so you can’t invite anyone
          just now.
        </Note>
      )}
      <Panel title={hosted.length > 0 ? "Who hosts what" : undefined}>
        {hosted.length === 0 ? (
          <EmptyState
            className="px-5"
            title="No co-hosts yet"
            description="Two experts can give a webinar or class together, and share what it earns."
            action={invite}
          />
        ) : (
          <PanelRows>
            {hosted.map((p) => {
              const host = p.host?.name ?? "The organisation";
              return (
                <ShareRow
                  key={p.planId}
                  title={p.title}
                  detail={teamLine(p, host)}
                  share={teamShares(p)}
                  onOpen={() => setPicked({ ...p, host })}
                />
              );
            })}
          </PanelRows>
        )}
      </Panel>
      {hosted.length > 0 && invite && <div>{invite}</div>}
      {choosing && (
        <ChoosePlan
          plans={plans}
          onClose={() => setChoosing(false)}
          onChoose={(plan) => {
            setChoosing(false);
            setPicked(plan);
          }}
        />
      )}
      {open && <TeamDrawer plan={open} onClose={() => setPicked("none")} />}
    </>
  );
}
