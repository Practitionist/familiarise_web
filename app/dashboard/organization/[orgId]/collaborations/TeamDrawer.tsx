"use client";

/**
 * Who gives one webinar or class, each person's share, and inviting another.
 * The organisation's managers and the plan's own expert use the same drawer.
 */
import { CollaboratorRow } from "@/components/collaborators/CollaboratorRow";
import { teamSharePercent } from "@/components/collaborators/format";
import { InviteDialog } from "@/components/collaborators/InviteDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { KeyValueList } from "@/components/dashboard/Section";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { usePlanTeam, type PlanRef } from "@/hooks/use-collaborations";
import { rupees } from "@/lib/dashboard/org-commerce/days";

export interface TeamPlan extends PlanRef {
  title: string;
  pricePaise: number;
  /** The expert who gives it, or "You". */
  host: string;
}

export function TeamDrawer({
  plan,
  onClose,
}: Readonly<{ plan: TeamPlan; onClose: () => void }>) {
  const ref = { planType: plan.planType, planId: plan.planId };
  const team = usePlanTeam(ref);

  const body = () => {
    if (team.isError) {
      return (
        <ErrorState
          title="We couldn’t load who gives this"
          description="Check your connection and try again."
          onRetry={() => void team.refetch()}
        />
      );
    }
    if (!team.data) return <PanelSkeleton />;
    const { members, canManage } = team.data;
    const pending = members.filter((m) => m.status === "PENDING").length;
    return (
      <div className="space-y-5 p-5">
        <KeyValueList
          items={[
            {
              label: "Price of a seat",
              value: plan.pricePaise > 0 ? rupees(plan.pricePaise) : "Free",
            },
            {
              label:
                plan.host === "You" ? "Your share" : `${plan.host}’s share`,
              value: `${100 - teamSharePercent(members)}% of each seat`,
            },
          ]}
        />
        {/* Takes the focus when a row that held it leaves the list. */}
        <section
          tabIndex={-1}
          aria-label="Co-hosts"
          className="space-y-3 outline-none"
        >
          <h3 className="text-sm font-semibold">Co-hosts</h3>
          {members.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nobody helps with this one yet.
            </p>
          ) : (
            <ul className="space-y-2">
              {members.map((member) => (
                <CollaboratorRow
                  key={member.id}
                  member={member}
                  planRef={ref}
                  planTitle={plan.title}
                  team={members}
                  canManage={canManage}
                />
              ))}
            </ul>
          )}
          {pending > 0 && (
            <p className="text-[13px] text-muted-foreground">
              Someone who hasn’t answered earns only on seats sold after they
              say yes.
            </p>
          )}
        </section>
        {canManage && (
          <InviteDialog
            planRef={ref}
            planTitle={plan.title}
            planPricePaise={plan.pricePaise}
            team={members}
            label="Invite a co-host"
          />
        )}
      </div>
    );
  };

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border px-5 py-4 pr-12 text-left">
          <SheetTitle className="break-words text-base">
            {plan.title}
          </SheetTitle>
          <SheetDescription>
            {plan.planType === "webinar" ? "Webinar" : "Class"} ·{" "}
            {plan.host === "You" ? "you give it" : `given by ${plan.host}`}
          </SheetDescription>
        </SheetHeader>
        {body()}
      </SheetContent>
    </Sheet>
  );
}
