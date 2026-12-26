"use client";

/** Co-hosting, for an expert: invitations to answer, what they help with, and who helps with theirs. */
import Link from "next/link";
import { useState } from "react";

import { formatDay, formatRole } from "@/components/collaborators/format";
import { EndCollaborationDialog } from "@/components/collaborators/EndCollaborationDialog";
import {
  InvitationAnswer,
  useInvitationTerms,
} from "@/components/collaborators/InvitationAnswer";
import {
  collaborationsOf,
  hostedPlansOf,
} from "@/components/collaborators/InvitationsPanel";
import {
  ClassEventList,
  ClassScheduleSummary,
  WebinarEventList,
  WebinarScheduleSummary,
} from "@/components/collaborators/ScheduleSummaries";
import { TermsSummary } from "@/components/collaborators/TermsSummary";
import type { CollaborationWithPlan } from "@/components/collaborators/types";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { Note } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { KeyValueList } from "@/components/dashboard/Section";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { useMyCollaborations } from "@/hooks/use-collaborations";
import { bpsToPercent, inviteExpiresAt } from "@/lib/collaborators/rules";
import { goHref } from "@/lib/dashboard/go";
import { useZoneClock } from "@/lib/time/use-zone-clock";
import { getInitials } from "@/utils/formatting";
import { ShareRow, teamLine, teamShares } from "./ShareRow";
import { TeamDrawer, type TeamPlan } from "./TeamDrawer";

const planOf = (c: CollaborationWithPlan) => c.webinarPlan ?? c.classPlan;
const hostOf = (c: CollaborationWithPlan) =>
  planOf(c)?.expertProfile?.user ?? null;
const kindOf = (c: CollaborationWithPlan) =>
  c.planType === "webinar" ? "Webinar" : "Class";

function Schedule({ collab }: Readonly<{ collab: CollaborationWithPlan }>) {
  const { webinarPlan: webinar, classPlan: cls } = collab;
  return (
    <div className="space-y-3">
      <h3 className="text-sm font-semibold">Sessions</h3>
      {webinar &&
        (webinar.webinars.length > 1 ? (
          <WebinarEventList plan={webinar} />
        ) : (
          <WebinarScheduleSummary plan={webinar} />
        ))}
      {cls &&
        (cls.classes.length > 1 ? (
          <ClassEventList plan={cls} />
        ) : (
          <ClassScheduleSummary plan={cls} />
        ))}
    </div>
  );
}

/** One invitation: what is asked, by when, and Yes or No. */
function Invitation({ collab }: Readonly<{ collab: CollaborationWithPlan }>) {
  const { zone } = useZoneClock();
  const { terms, changed, setChanged } = useInvitationTerms(collab);
  const host = hostOf(collab);
  const asks = host?.name ?? collab.invitedBy?.user.name ?? "An organisation";
  const answerBy = inviteExpiresAt(new Date(collab.updatedAt));
  return (
    <PanelRow
      leading={
        <Avatar className="h-9 w-9">
          <AvatarImage src={host?.image ?? undefined} alt="" />
          <AvatarFallback className="text-xs">
            {getInitials(asks)}
          </AvatarFallback>
        </Avatar>
      }
      title={`${asks} asked you to help with ${collab.planTitle}`}
      detail={
        <>
          {changed && (
            <strong className="block font-medium text-foreground">
              What’s offered has changed. Read it again before you say yes.
            </strong>
          )}
          As {formatRole(terms.role).toLowerCase()} · you’d get{" "}
          {terms.sharePercent}% of each seat · answer by{" "}
          {formatDay(answerBy, zone)}
        </>
      }
      actions={
        <InvitationAnswer
          collab={collab}
          terms={terms}
          onTermsChanged={setChanged}
          decline={
            <Button
              variant="outline"
              className="min-h-10"
              aria-label={`Say no to ${collab.planTitle}`}
            >
              No
            </Button>
          }
          accept={
            <Button
              className="min-h-10"
              aria-label={`Say yes to ${collab.planTitle}`}
            >
              Yes
            </Button>
          }
        >
          <div className="space-y-5">
            <TermsSummary
              role={terms.role}
              sharePercent={terms.sharePercent}
              audience="collaborator"
              planPricePaise={collab.planPrice}
              expiresAt={answerBy}
            />
            <Schedule collab={collab} />
            <p className="text-[13px] text-muted-foreground">
              Every session goes on your calendar once you say yes.
            </p>
          </div>
        </InvitationAnswer>
      }
    />
  );
}

/** One plan the viewer helps with: their part in it, the team, the sessions, and leaving. */
function HelpingDrawer({
  collab,
  onClose,
}: Readonly<{ collab: CollaborationWithPlan; onClose: () => void }>) {
  const others = (planOf(collab)?.collaborators ?? []).filter(
    (c) => c.id !== collab.id && c.status === "ACCEPTED",
  );
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border px-5 py-4 pr-12 text-left">
          <SheetTitle className="break-words text-base">
            {collab.planTitle}
          </SheetTitle>
          <SheetDescription>
            {kindOf(collab)} · given by{" "}
            {hostOf(collab)?.name ?? "an organisation"}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 p-5">
          <TermsSummary
            role={collab.role}
            sharePercent={bpsToPercent(collab.revenueShareBps)}
            audience="collaborator"
            planPricePaise={collab.planPrice}
          />
          {others.length > 0 && (
            <KeyValueList
              items={others.map((c) => ({
                label: formatRole(c.role),
                value: c.expertProfile.user.name ?? "An expert",
              }))}
            />
          )}
          <Schedule collab={collab} />
          <div>
            <EndCollaborationDialog
              kind="leave"
              planRef={{ planType: collab.planType, planId: collab.planId }}
              planTitle={collab.planTitle}
              collaboratorId={collab.id}
              personName="You"
              trigger={
                <Button variant="outline" className="min-h-10">
                  Stop helping with this
                </Button>
              }
            />
          </div>
        </div>
      </SheetContent>
    </Sheet>
  );
}

export function CoHosting({ orgId }: Readonly<{ orgId: string }>) {
  const read = useMyCollaborations({ orgScope: orgId });
  const [openId, setOpenId] = useState<string | null>(null);
  const [team, setTeam] = useState<TeamPlan | null>(null);

  if (read.isError) {
    return (
      <ErrorState
        title="We couldn’t load your co-hosting"
        description="Nothing has changed. Check your connection and try again."
        onRetry={() => void read.refetch()}
      />
    );
  }
  if (!read.data) return <PanelRowsSkeleton rows={3} />;

  const mine = collaborationsOf(read.data);
  const asked = mine.filter((c) => c.status === "PENDING");
  const helping = mine.filter((c) => c.status === "ACCEPTED");
  const hosted = hostedPlansOf(read.data);
  const open = helping.find((c) => c.id === openId);

  if (mine.length === 0 && hosted.length === 0) {
    return (
      <Panel>
        <EmptyState
          className="px-5"
          title="No invitations"
          description="When someone asks you to give a session together, it shows here."
        />
      </Panel>
    );
  }

  return (
    <>
      {mine.some((c) => c.payoutAccountReady === false) && (
        <Note
          action={
            <Button
              asChild
              variant="outline"
              className="min-h-10 bg-background"
            >
              <Link href={goHref("expert", "settings/get-paid")}>
                Add bank account
              </Link>
            </Button>
          }
        >
          <strong className="font-semibold">
            Your share needs somewhere to go.
          </strong>{" "}
          Add a bank account so we can pay you for these.
        </Note>
      )}
      {asked.length > 0 && (
        <Panel title="Needs your answer" count={asked.length}>
          <PanelRows>
            {asked.map((c) => (
              <Invitation key={c.id} collab={c} />
            ))}
          </PanelRows>
        </Panel>
      )}
      {helping.length > 0 && (
        <Panel title="You co-host">
          <PanelRows>
            {helping.map((c) => (
              <ShareRow
                key={c.id}
                title={c.planTitle}
                detail={`${kindOf(c)} · with ${hostOf(c)?.name ?? "an organisation"}`}
                share={`${bpsToPercent(c.revenueShareBps)}%`}
                onOpen={() => setOpenId(c.id)}
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      {hosted.length > 0 && (
        <Panel title="Who helps with yours">
          <PanelRows>
            {hosted.map((p) => (
              <ShareRow
                key={p.planId}
                title={p.title}
                detail={teamLine(p, "You")}
                share={teamShares(p)}
                onOpen={() => setTeam({ ...p, host: "You" })}
              />
            ))}
          </PanelRows>
        </Panel>
      )}
      {open && <HelpingDrawer collab={open} onClose={() => setOpenId(null)} />}
      {team && <TeamDrawer plan={team} onClose={() => setTeam(null)} />}
    </>
  );
}
