"use client";

/** Offerings › Co-hosts: who gives each webinar and class, and inviting someone to help. */
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useState } from "react";

import { hostedPlansOf } from "@/components/collaborators/InvitationsPanel";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SelectField } from "@/components/dashboard/form/fields";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Button } from "@/components/ui/button";
import { useMyCollaborations } from "@/hooks/use-collaborations";
import { ShareRow, teamLine, teamShares } from "../../collaborations/ShareRow";
import { TeamDrawer, type TeamPlan } from "../../collaborations/TeamDrawer";
import { FormDialog } from "../../settings/parts";
import { useOrgRole } from "../../useOrgRole";
import { fetchPlans, offeringsKey, type Offering } from "../offerings-api";

/** The webinars and classes someone can still be invited to. */
function teamPlans(offerings: Offering[]): TeamPlan[] {
  return offerings.flatMap((o) =>
    (o.kind === "webinar" || o.kind === "class") && o.state !== "off-sale"
      ? [
          {
            planType: o.kind,
            planId: o.id,
            title: o.title,
            pricePaise: o.pricePaise,
            host: o.expert ?? "the organisation",
          },
        ]
      : [],
  );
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

  const plans = teamPlans(offerings.data ?? []);
  const open =
    picked === null
      ? plans.find((p) => p.planId === linked)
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
