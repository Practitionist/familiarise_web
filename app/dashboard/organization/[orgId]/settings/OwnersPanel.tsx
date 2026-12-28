"use client";

/** Settings › Ownership and closing: who owns the organisation, a way out, and closing it. */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { SelectField } from "@/components/dashboard/form/fields";
import { Blocked } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { orgDetailsQueryKey } from "@/lib/api/organizations/org-details";
import {
  getJson,
  orgApi,
  RefusalError,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { closingBlockers } from "@/lib/enterprise/closing-blockers";
import { MEMBER_ROLE_LABEL } from "@/lib/labels/org-labels";
import {
  MembersListResponseSchema,
  type MemberRow,
} from "@/schemas/organizations";
import { getInitials } from "@/utils/formatting";
import { ZonedDay } from "../billing/ZonedDay";
import { LeaveOrganization } from "../LeaveOrganization";
import { useOrgRole } from "../useOrgRole";
import { WithSettings } from "./parts";
import { settingsKey } from "./settings-api";

const PER_PAGE = 100;
/** People who already help run the organisation; a learner or expert is made staff on Members first. */
const STAFF = "MAINTAINER,BILLING_ADMIN,MANAGER,SUPPORT";

const peopleKey = (orgId: string, role: string) => [
  "org-members",
  orgId,
  "ownership",
  role,
];

const fetchPeople = (orgId: string, role: string) =>
  getJson(
    orgApi(
      orgId,
      `members?${new URLSearchParams({ role, status: "ACTIVE", perPage: String(PER_PAGE) })}`,
    ),
    MembersListResponseSchema,
  );

const nameOf = (m: MemberRow) => m.user.name ?? m.user.email;

/** 204 is a full delete; this body is a closed organisation whose records stay. */
const closedSchema = z.object({ softDeleted: z.literal(true) });

function Owners({
  orgId,
  owners,
}: Readonly<{ orgId: string; owners: MemberRow[] }>) {
  const { can } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const adds = can("org.delete");
  const [chosen, setChosen] = useState("");
  const [asking, setAsking] = useState(false);
  const staff = useQuery({
    queryKey: peopleKey(orgId, STAFF),
    queryFn: () => fetchPeople(orgId, STAFF),
    enabled: adds,
  });
  const people = staff.data?.data ?? [];
  const person = people.find((m) => m.id === chosen);
  const more = (staff.data?.meta?.total ?? 0) > people.length;
  return (
    <Panel title="Owners">
      <PanelRows>
        {owners.map((m) => (
          <PanelRow
            key={m.id}
            leading={
              <Avatar className="h-9 w-9">
                {m.user.image && <AvatarImage src={m.user.image} alt="" />}
                <AvatarFallback className="text-xs">
                  {getInitials(nameOf(m))}
                </AvatarFallback>
              </Avatar>
            }
            title={nameOf(m)}
            detail={
              <>
                {m.user.name && `${m.user.email} · `}Joined{" "}
                <ZonedDay at={m.createdAt} />
              </>
            }
          />
        ))}
      </PanelRows>
      {adds && (
        <div className="border-t border-border p-4 sm:p-5">
          {staff.isError ? (
            <p role="alert" className="text-sm text-destructive">
              We couldn’t load who can become an owner.{" "}
              <button
                type="button"
                className="min-h-6 font-medium underline underline-offset-4"
                onClick={() => void staff.refetch()}
              >
                Try again
              </button>
            </p>
          ) : staff.data && people.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              Nobody else helps run the organisation yet. Give someone a role on
              Members first, then make them an owner here.
            </p>
          ) : (
            <>
              <SelectField
                className="sm:max-w-sm"
                label="Make someone else an owner too"
                value={chosen}
                onChange={setChosen}
                placeholder="Choose a person"
                disabled={!staff.data}
                options={people.map((m) => ({
                  value: m.id,
                  label: `${nameOf(m)}, ${MEMBER_ROLE_LABEL[m.role].toLowerCase()}`,
                }))}
                hint={`They get everything you can do, including money and closing.${more ? ` This lists the first ${people.length}; change anyone else’s role on Members.` : ""}`}
              />
              <Button
                className="mt-3 min-h-10"
                disabled={!person}
                onClick={() => setAsking(true)}
              >
                Add owner
              </Button>
            </>
          )}
        </div>
      )}
      {person && (
        <ConfirmDialog
          open={asking}
          onOpenChange={setAsking}
          title={`Make ${nameOf(person)} an owner?`}
          description="They can then change anything here, including money, sign-in and closing the organisation. You stay an owner."
          confirmLabel="Make owner"
          requireTyped={nameOf(person)}
          confirmFor={person.id}
          onConfirm={async () => {
            try {
              await sendJson(orgApi(orgId, `members/${person.id}`), "PATCH", {
                role: "OWNER",
              });
            } catch (error) {
              throw new Error(refusalText(error));
            }
            setChosen("");
            toast({ title: `${nameOf(person)} is an owner now` });
            await queryClient.invalidateQueries({
              queryKey: ["org-members", orgId],
            });
          }}
        />
      )}
    </Panel>
  );
}

export function CloseOrganization({
  orgId,
  name,
  slug,
}: Readonly<{ orgId: string; name: string; slug: string }>) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const [open, setOpen] = useState<ReturnType<typeof closingBlockers>>([]);
  const close = async () => {
    let answer: unknown;
    try {
      answer = await sendJson(`/api/organizations/${orgId}`, "DELETE");
    } catch (error) {
      const items =
        error instanceof RefusalError ? closingBlockers(error.body, orgId) : [];
      if (items.length === 0) throw new Error(refusalText(error));
      setOpen(items);
      return;
    }
    queryClient.removeQueries({ queryKey: settingsKey(orgId) });
    queryClient.removeQueries({ queryKey: orgDetailsQueryKey(orgId) });
    // The message outlives the page, so it is read where the person lands.
    toast(
      closedSchema.safeParse(answer).success
        ? {
            title: `${name} is closed`,
            description:
              "Its records are kept, because it has payments or products to account for.",
          }
        : {
            title: `${name} is deleted`,
            description: "Nothing of it is left on Familiarise.",
          },
    );
    router.push("/dashboard");
  };
  return (
    <Panel title="Close">
      <PanelRows>
        <PanelRow
          title={`Close ${name}`}
          detail="First end your contracts, pay what’s owed and empty the wallet."
          actions={
            <Button
              variant="outline"
              className="min-h-10"
              aria-label={`Close it: ${name}`}
              onClick={() => setAsking(true)}
            >
              Close it
            </Button>
          }
        />
      </PanelRows>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Close ${name}?`}
        description="Members lose access and programs stop. If there are invoices, payments or products, even a draft one, we close it and keep those records. If there are none, it’s deleted. This can’t be undone."
        confirmLabel="Close it"
        tone="destructive"
        requireTyped={slug}
        onConfirm={close}
      />
      {open.length > 0 && (
        <Blocked
          title={`You can’t close ${name} yet`}
          description="Nothing has changed. Finish these first, so no money is lost."
          blockers={open}
          onClose={() => setOpen([])}
        />
      )}
    </Panel>
  );
}

export function OwnersPanel({ orgId }: Readonly<{ orgId: string }>) {
  const { can, role } = useOrgRole(orgId);
  const owners = useQuery({
    queryKey: peopleKey(orgId, "OWNER"),
    queryFn: () => fetchPeople(orgId, "OWNER"),
  });
  const onlyOwner = role === "OWNER" && owners.data?.data.length === 1;
  return (
    <WithSettings orgId={orgId}>
      {({ organization: { name, slug } }) => (
        <div className="space-y-6">
          {owners.data ? (
            <Owners orgId={orgId} owners={owners.data.data} />
          ) : owners.isError ? (
            <ErrorState
              title="We couldn’t load the owners"
              onRetry={() => void owners.refetch()}
            />
          ) : (
            <PanelRowsSkeleton />
          )}
          <Panel title="Leave">
            <LeaveOrganization
              orgId={orgId}
              name={name}
              className="border-t-0 px-4 py-3 sm:px-5"
              disabled={onlyOwner}
              note={
                onlyOwner
                  ? "You’re the only owner, so add another first."
                  : undefined
              }
            />
          </Panel>
          {can("org.delete") && (
            <CloseOrganization orgId={orgId} name={name} slug={slug} />
          )}
        </div>
      )}
    </WithSettings>
  );
}
