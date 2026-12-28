"use client";

import { useRouter } from "next/navigation";
import { use, useState, type FormEvent } from "react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { z } from "zod";

import { EmptyState, NoResults } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { FilterBar } from "@/components/dashboard/FilterBar";
import { TextField, Tick, TwoFields } from "@/components/dashboard/form/fields";
import { Note } from "@/components/dashboard/form/parts";
import {
  DashboardContent,
  DashboardHeader,
} from "@/components/dashboard/PageScaffold";
import { Panel } from "@/components/dashboard/Panel";
import { PanelSkeleton } from "@/components/dashboard/PanelSkeleton";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { TablePagination } from "@/components/dashboard/TablePagination";
import { useSetBreadcrumbLabel } from "@/components/dashboard/breadcrumb-override";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { checkAssignee } from "@/lib/api/organizations/sponsor-seat";
import { useSession } from "@/lib/auth-client";
import { dayKey, dayStart, todayKey } from "@/lib/dashboard/org-commerce/days";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import { nextPeriodEnd } from "@/lib/enterprise/cycle-engine";
import { useOrgRole, useRequireOrgAccess } from "../../../useOrgRole";
import {
  fetchProgram,
  fetchRoster,
  isOnIt,
  programKey,
  programsKey,
  rosterKey,
} from "../../program-api";
import { peopleCount } from "../../program-words";
import { Initials } from "../ProgramPeople";

const PAGE = 20;
/** The most the server adds in one request. */
const AT_ONCE = 100;

const members = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      status: z.string(),
      persona: z.string().nullable(),
      user: z.object({
        id: z.string(),
        name: z.string().nullable(),
        email: z.string(),
      }),
    }),
  ),
  meta: z.object({ total: z.number() }).optional(),
});

function fetchLearners(
  orgId: string,
  q: string,
  page: number,
  perPage: number,
) {
  const query = new URLSearchParams({
    status: "ACTIVE",
    persona: "LEARNER",
    page: String(page),
    perPage: String(perPage),
    ...(q && { q }),
  });
  return getJson(orgApi(orgId, `members?${query}`), members);
}

/** A month from today, the length a new place gets unless it is changed. */
function inAMonth() {
  const day = new Date(`${todayKey()}T00:00:00+05:30`);
  return dayKey(nextPeriodEnd(day, "MONTHLY").toISOString());
}

export default function AddPeoplePage({
  params,
}: Readonly<{ params: Promise<{ orgId: string; programId: string }> }>) {
  const { orgId, programId } = use(params);
  const { orgActive } = useOrgRole(orgId);
  const { allowed } = useRequireOrgAccess(orgId, {
    permission: "programs.assign",
    canSponsor: true,
  });
  const router = useRouter();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const { data: session } = useSession();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [chosen, setChosen] = useState<string[]>([]);
  const [from, setFrom] = useState(todayKey);
  const [until, setUntil] = useState(inAMonth);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const program = useQuery({
    queryKey: programKey(orgId, programId),
    queryFn: () => fetchProgram(orgId, programId),
    enabled: allowed,
  });
  const roster = useQuery({
    queryKey: rosterKey(orgId, programId),
    queryFn: () => fetchRoster(orgId, programId),
    enabled: allowed,
  });
  const learners = useQuery({
    queryKey: ["org-members", orgId, "learners", search, page],
    queryFn: () => fetchLearners(orgId, search, page, PAGE),
    enabled: allowed,
    placeholderData: keepPreviousData,
  });
  useSetBreadcrumbLabel(program.data?.name);

  if (!allowed) return null;

  const back = `/dashboard/organization/${orgId}/programs/${programId}`;
  const p = program.data;
  const onIt = new Set(
    (roster.data ?? []).filter((a) => isOnIt(a)).map((a) => a.orgMembership.id),
  );
  // The assign route's own rule; nobody may add themself.
  const addable = (list: z.output<typeof members>["data"]) =>
    list.filter(
      (m) => checkAssignee(m, m.id, null).ok && m.user.id !== session?.user.id,
    );
  const shown = addable(learners.data?.data ?? []);
  const free = shown.filter((m) => !onIt.has(m.id)).map((m) => m.id);
  const total = learners.data?.meta?.total ?? shown.length;

  const choose = (ids: string[]) => {
    setChosen((now) => [...new Set([...now, ...ids])]);
    setError(null);
  };
  const chooseAll = async () => {
    try {
      const all = await fetchLearners(orgId, search, 1, AT_ONCE);
      choose(
        addable(all.data)
          .filter((m) => !onIt.has(m.id))
          .map((m) => m.id),
      );
    } catch (error_) {
      setError(refusalText(error_));
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const start = dayStart(from);
    const end = dayStart(until);
    if (chosen.length === 0) return setError("Choose at least one person.");
    if (chosen.length > AT_ONCE) {
      return setError(`Add up to ${AT_ONCE} people at a time.`);
    }
    if (!start || !end || until <= from) {
      return setError("The last day must be after the first.");
    }
    setSaving(true);
    setError(null);
    try {
      await sendJson(
        orgApi(orgId, `programs/${programId}/assignments`),
        "POST",
        {
          orgMembershipIds: chosen,
          periodStart: start.toISOString(),
          periodEnd: end.toISOString(),
        },
      );
      setDone(true);
      toast({
        title: `${peopleCount(chosen.length)} added.`,
        description: "Each gets an email and a notification.",
      });
      router.push(back);
      await queryClient.invalidateQueries({ queryKey: programsKey(orgId) });
    } catch (error_) {
      setError(refusalText(error_));
      setSaving(false);
    }
  };

  const picker = () => {
    if (learners.isError || roster.isError) {
      return (
        <ErrorState
          title="Couldn’t load your members"
          onRetry={() => {
            void learners.refetch();
            void roster.refetch();
          }}
        />
      );
    }
    if (!learners.data || !roster.data) return <PanelSkeleton />;
    return (
      <>
        <FilterBar
          className="border-b border-border px-4 py-3 sm:px-5"
          search={{
            label: "Search by name or email",
            value: search,
            onChange: (v) => {
              setSearch(v);
              setPage(1);
            },
          }}
        />
        {shown.length === 0 ? (
          search ? (
            <NoResults />
          ) : (
            <EmptyState
              className="px-5"
              title="No members who learn yet"
              description="Invite people under Members, then add them here."
            />
          )
        ) : (
          <div className="divide-y divide-border px-4 sm:px-5">
            {shown.map((m) => {
              const already = onIt.has(m.id);
              const name = m.user.name ?? m.user.email;
              return (
                <Tick
                  key={m.id}
                  leading={<Initials name={name} />}
                  label={name}
                  detail={already ? "Already on this program" : m.user.email}
                  disabled={already}
                  checked={already || chosen.includes(m.id)}
                  onChange={(on) =>
                    on
                      ? choose([m.id])
                      : setChosen((now) => now.filter((id) => id !== m.id))
                  }
                />
              );
            })}
          </div>
        )}
        <TablePagination
          page={page}
          pageSize={PAGE}
          total={total}
          onPageChange={setPage}
          className="border-t border-border px-4 py-3 sm:px-5"
        />
        <p
          aria-live="polite"
          className="border-t border-border px-4 py-3 text-sm sm:px-5"
        >
          <strong className="font-semibold">
            {chosen.length === 0
              ? "Nobody chosen yet."
              : `${peopleCount(chosen.length)} chosen.`}
          </strong>{" "}
          {chosen.length > AT_ONCE && `Add up to ${AT_ONCE} at a time.`}
        </p>
      </>
    );
  };

  const open = orgActive && (!p || p.status === "ACTIVE");

  return (
    <>
      <DashboardHeader
        title="Add people"
        description={p?.name}
        back={{ href: back, label: p?.name ?? "The program" }}
      />
      <DashboardContent>
        {!open ? (
          <Note>
            {orgActive
              ? "People can be added only while the program is in use."
              : "People can be added once the organisation is active."}
          </Note>
        ) : (
          <form
            onSubmit={(e) => void submit(e)}
            className="space-y-6"
            noValidate
          >
            <Panel
              title="Who"
              action={
                free.length > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    className="min-h-10"
                    onClick={() =>
                      total <= AT_ONCE ? void chooseAll() : choose(free)
                    }
                  >
                    {total <= AT_ONCE ? "Choose all" : "Choose this page"}
                  </Button>
                )
              }
            >
              {picker()}
            </Panel>
            <Panel title="For how long" padded>
              <TwoFields>
                <TextField
                  label="From"
                  type="date"
                  value={from}
                  onChange={setFrom}
                />
                <TextField
                  label="Until"
                  type="date"
                  value={until}
                  onChange={setUntil}
                  hint="Their place ends on this day unless the program renews it."
                />
              </TwoFields>
            </Panel>
            {error && <Note tone="error">{error}</Note>}
            <SettingsSaveBar
              pinned
              guardLeave
              unsaved={!done && chosen.length > 0}
              isSaving={saving}
              saveLabel="Add them"
              resetLabel="Cancel"
              onReset={() => router.push(back)}
            />
          </form>
        )}
      </DashboardContent>
    </>
  );
}
