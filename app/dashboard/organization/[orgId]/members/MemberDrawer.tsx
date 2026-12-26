"use client";

/**
 * One person: their role, their places on programs and, for someone who may
 * manage them, the changes and removal. The server refuses whatever the fields
 * do not offer.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { ErrorState } from "@/components/dashboard/ErrorState";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { SelectField, TextField } from "@/components/dashboard/form/fields";
import { KeyValueList } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { UsageMeter } from "@/components/dashboard/UsageMeter";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { toast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { dayAndMonth } from "@/lib/dashboard/org-commerce/days";
import {
  refusedSessions,
  type HostedSession,
} from "@/lib/enterprise/removal-obligations";
import { isBlockedPersonaTransition } from "@/lib/enterprise/role-transitions";
import { ApiResponseError } from "@/lib/fetch-helpers";
import {
  MEMBER_ROLE_LABEL,
  MEMBER_STATUS_LABEL,
  MEMBER_STATUS_TONE,
  MemberRoleSchema,
  expertVerificationLabel,
  getInvitablePersonas,
  getInvitableRoles,
} from "@/lib/labels/org-labels";
import { reviewerCountLabel } from "@/lib/reviews-display";
import { formatDateLabel } from "@/lib/time/display";
import { useViewerZone } from "@/lib/time/use-viewer-zone";

import { usedOutOf } from "../programs/program-words";
import { useOrgRole } from "../useOrgRole";
import { HostedSessionsList } from "./HostedSessionsList";
import {
  fetchMember,
  memberKey,
  updateMember,
  type MemberDetail,
} from "./members-api";
import { OWNER_ONLY_ROLES, TAKES_PART, roleWords } from "./people-words";
import { RemoveMemberDialog } from "./RemoveMemberDialog";

const NONE = "NONE";
const PAID_TO = {
  SELF: "Their own bank account",
  ORGANIZATION: "The organisation, which pays them itself",
};

type Member = MemberDetail["membership"];

function ReadOnlyFacts({ member }: Readonly<{ member: Member }>) {
  return (
    <KeyValueList
      items={[
        { label: "Role", value: roleWords(member.role, member.persona) },
        { label: "Department", value: member.departmentLabel || "None" },
        {
          label: "Status",
          value: (
            <StatusBadge
              label={MEMBER_STATUS_LABEL[member.status]}
              tone={MEMBER_STATUS_TONE[member.status]}
            />
          ),
        },
        ...(member.payoutRecipient && member.persona === "EXPERT"
          ? [{ label: "Paid to", value: PAID_TO[member.payoutRecipient] }]
          : []),
      ]}
    />
  );
}

function Places({
  orgId,
  programs,
}: Readonly<{
  orgId: string;
  programs: NonNullable<MemberDetail["programs"]>;
}>) {
  return (
    <section>
      <h3 className="border-y border-border bg-muted/50 px-5 py-2 text-[13px] font-medium text-muted-foreground">
        Programs
      </h3>
      {programs.length === 0 ? (
        <p className="px-5 py-4 text-sm text-muted-foreground">
          Not on a program. Add people from a program’s page.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {programs.map((p) => (
            <li key={p.assignmentId}>
              <Link
                href={`/dashboard/organization/${orgId}/programs/${p.programId}`}
                className="flex min-h-[60px] flex-wrap items-center gap-3 px-5 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <span className="min-w-0 flex-1 basis-40">
                  <span className="block break-words text-sm font-medium">
                    {p.name}
                  </span>
                  <span className="block text-[13px] text-muted-foreground">
                    Until {dayAndMonth(p.periodEnd)}
                  </span>
                </span>
                <span className="w-full sm:w-44">
                  <UsageMeter
                    used={p.included}
                    total={p.total}
                    label={usedOutOf(p.unit, p.included, p.total, p.extra)}
                  />
                </span>
                <ChevronRight
                  className="hidden h-4 w-4 shrink-0 text-muted-foreground sm:block"
                  aria-hidden
                />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The fields and buttons for someone who may change this membership. */
function EditMember({
  orgId,
  member,
  own,
  onClose,
  places,
}: Readonly<{
  orgId: string;
  member: Member;
  /** The viewer's own row: nobody changes their own role or status. */
  own: boolean;
  onClose: () => void;
  /** Their programs, shown between the fields and the buttons. */
  places: ReactNode;
}>) {
  const viewer = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const [role, setRole] = useState(member.role);
  const [persona, setPersona] = useState(member.persona);
  const [department, setDepartment] = useState(member.departmentLabel ?? "");
  const [status, setStatus] = useState(member.status);
  const [paidTo, setPaidTo] = useState(member.payoutRecipient ?? "SELF");
  const [error, setError] = useState<string | null>(null);
  // The bookings a refused suspension still names.
  const [sessions, setSessions] = useState<HostedSession[]>([]);
  const [removing, setRemoving] = useState(false);

  // Finance only, and never written unless it was read.
  const canSetPaidTo =
    viewer.can("members.payoutRecipient.change") &&
    member.payoutRecipient !== undefined;
  const ownerOnlyChoice =
    OWNER_ONLY_ROLES.has(role) && !viewer.can("members.role.grant.governance");
  const blockedSwitch = isBlockedPersonaTransition(member.persona, persona);
  const needsPersona = role === "MEMBER" && persona === null;
  const base = `/dashboard/organization/${orgId}`;
  const links = {
    ...(viewer.can("operations.read") && {
      upcomingSessions: `${base}/appointments?tab=everyone&q=${encodeURIComponent(member.user.name ?? member.user.email)}`,
    }),
    ...(viewer.can("programs.read") && { liveSeats: `${base}/programs` }),
    ...(viewer.can("billing.read") && {
      overageInflight: `${base}/billing`,
      pendingRefunds: `${base}/billing`,
    }),
    ...(viewer.can("payouts.read") && { unpaidEarnings: `${base}/payouts` }),
    ...(viewer.can("disputes.read") && {
      openDisputes: `${base}/billing?tab=disputes`,
    }),
  };

  const save = useMutation({
    mutationFn: () =>
      updateMember(orgId, member.id, {
        role,
        persona,
        status,
        ...(department.trim() !== (member.departmentLabel ?? "") && {
          departmentLabel: department.trim() || null,
        }),
        ...(persona === "EXPERT" &&
          canSetPaidTo && { payoutRecipient: paidTo }),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["org-members", orgId],
      });
      toast({ title: "Saved." });
      onClose();
    },
    onError: (err: Error) => {
      setError(err.message);
      setSessions(
        err instanceof ApiResponseError ? refusedSessions(err.body) : [],
      );
    },
  });

  const roles = getInvitableRoles({
    role: viewer.role,
    persona: viewer.persona,
  });
  const personas = getInvitablePersonas(viewer.canSponsor, viewer.canHost);
  const withCurrent = <T,>(list: T[], current: T) =>
    list.includes(current) ? list : [current, ...list];

  return (
    <>
      <div className="space-y-4 p-5">
        <SelectField
          label="Role"
          value={role}
          onChange={(v) => setRole(MemberRoleSchema.parse(v))}
          disabled={own}
          hint={
            own
              ? "Nobody changes their own role. Ask another owner or maintainer."
              : viewer.can("members.role.grant.governance")
                ? undefined
                : "Only an owner can choose Billing admin, Maintainer or Owner."
          }
          options={withCurrent(roles, member.role).map((r) => ({
            value: r,
            label: MEMBER_ROLE_LABEL[r],
          }))}
        />
        <SelectField
          label="Takes part as"
          value={persona ?? NONE}
          onChange={(v) => setPersona(personas.find((p) => p === v) ?? null)}
          disabled={own}
          hint="To switch between learning and teaching, remove them and invite them again."
          options={[
            { value: NONE, label: "Manages only" },
            ...(member.persona
              ? withCurrent(personas, member.persona)
              : personas
            ).map((p) => ({ value: p, label: TAKES_PART[p] })),
          ]}
        />
        <TextField
          label="Department"
          optional
          value={department}
          onChange={setDepartment}
        />
        <SelectField
          label="Status"
          value={status}
          onChange={(v) => setStatus(v === "SUSPENDED" ? v : "ACTIVE")}
          disabled={own}
          hint={
            member.persona === "EXPERT" &&
            member.status === "ACTIVE" &&
            status === "SUSPENDED"
              ? "A suspended expert can’t host sessions here, and their offerings come off sale until you make them active again. Cancel or finish their upcoming sessions first."
              : "A suspended member keeps sessions already booked and can’t book more."
          }
          options={[
            { value: "ACTIVE", label: "Active" },
            { value: "SUSPENDED", label: "Suspended" },
            ...(member.status === "PENDING" || member.status === "REMOVED"
              ? [
                  {
                    value: member.status,
                    label: MEMBER_STATUS_LABEL[member.status],
                  },
                ]
              : []),
          ]}
        />
        {persona === "EXPERT" && canSetPaidTo && (
          <SelectField
            label="Where they are paid"
            value={paidTo}
            onChange={(v) =>
              setPaidTo(v === "ORGANIZATION" ? "ORGANIZATION" : "SELF")
            }
            hint="Their share of the sessions they give here."
            options={[
              { value: "SELF", label: PAID_TO.SELF },
              { value: "ORGANIZATION", label: PAID_TO.ORGANIZATION },
            ]}
          />
        )}
        {blockedSwitch && (
          <p role="alert" className="text-sm text-destructive">
            Nobody switches between learning and teaching. Remove them and
            invite them again.
          </p>
        )}
        {needsPersona && (
          <p role="alert" className="text-sm text-destructive">
            A member needs to learn or teach. Choose one.
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        <HostedSessionsList orgId={orgId} sessions={sessions} />
      </div>
      {places}
      <div className="sticky bottom-0 mt-auto flex flex-wrap items-center justify-end gap-2 border-t border-border bg-background px-5 py-3">
        {!own && (
          <Button
            variant="outline"
            className="min-h-10"
            onClick={() => setRemoving(true)}
          >
            Remove
          </Button>
        )}
        <Button
          className="min-h-10"
          disabled={
            save.isPending || blockedSwitch || needsPersona || ownerOnlyChoice
          }
          onClick={() => {
            setError(null);
            save.mutate();
          }}
        >
          {save.isPending ? "Saving…" : "Save changes"}
        </Button>
      </div>
      {removing && (
        <RemoveMemberDialog
          orgId={orgId}
          member={member}
          canForce={viewer.can("members.remove.force")}
          links={links}
          onClose={() => setRemoving(false)}
          onRemoved={onClose}
        />
      )}
    </>
  );
}

export function MemberDrawer({
  orgId,
  memberId,
  onClose,
}: Readonly<{ orgId: string; memberId: string; onClose: () => void }>) {
  const viewer = useOrgRole(orgId);
  const { zone } = useViewerZone();
  const { data: session } = useSession();
  const one = useQuery({
    queryKey: memberKey(orgId, memberId),
    queryFn: () => fetchMember(orgId, memberId),
  });
  const member = one.data?.membership;
  const profile = member?.expertProfile;
  // Compared by email: the session's user id is not the membership's.
  const own =
    member?.user.email.toLowerCase() === session?.user?.email?.toLowerCase();
  const manages = viewer.can("members.manage");
  const ownersOnly =
    member !== undefined &&
    OWNER_ONLY_ROLES.has(member.role) &&
    !viewer.can("members.role.grant.governance");
  const name = member?.user.name ?? member?.user.email ?? "Person";

  const body = () => {
    if (one.isError) {
      return (
        <ErrorState
          title="We couldn’t load this person"
          description="Check your connection and try again."
          onRetry={() => void one.refetch()}
        />
      );
    }
    if (!member) return <PanelSkeleton />;
    const editable = manages && !ownersOnly;
    const places = one.data?.programs && viewer.canSponsor && (
      <Places orgId={orgId} programs={one.data.programs} />
    );
    return (
      <>
        <div className="border-b border-border p-5">
          <KeyValueList
            items={[
              {
                label: "Joined",
                value: formatDateLabel(new Date(member.createdAt), { zone }),
              },
              ...(profile
                ? [
                    {
                      label: "As an expert",
                      value: expertVerificationLabel(profile.isVerified),
                      hint: [
                        profile.headline,
                        profile.publishedRating === null
                          ? null
                          : `${profile.publishedRating.toFixed(1)} from ${reviewerCountLabel(profile.ratedReviewerCount)}`,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                    },
                  ]
                : []),
            ]}
          />
        </div>
        {!editable && (
          <div className="space-y-3 p-5">
            <ReadOnlyFacts member={member} />
            {manages && ownersOnly && (
              <p className="text-[13px] text-muted-foreground">
                Only an owner can change or remove an owner, maintainer or
                billing admin.
              </p>
            )}
          </div>
        )}
        {editable && (
          <EditMember
            key={member.id}
            orgId={orgId}
            member={member}
            own={own}
            onClose={onClose}
            places={places}
          />
        )}
        {!editable && places}
      </>
    );
  };

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-xl">
        <SheetHeader className="border-b border-border px-5 py-4 pr-12 text-left">
          <SheetTitle className="break-words text-base">{name}</SheetTitle>
          <SheetDescription className="break-words">
            {member?.user.email ?? "Loading"}
          </SheetDescription>
        </SheetHeader>
        {body()}
      </SheetContent>
    </Sheet>
  );
}
