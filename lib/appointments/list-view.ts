import { formatInViewerZone } from "@/lib/time/viewer-zone";
import { filedAt } from "./bucket";
import { appointmentStatusChip } from "./occurrences";
import type {
  AppointmentBucket,
  AppointmentKind,
  AppointmentVM,
} from "./view-model";

export type ListBucket = AppointmentBucket | "all";
export type ListSort =
  "soonest" | "latest" | "person" | "plan" | "type" | "status";
export type ListGroup = "day" | "type" | "person";

export const KIND_GROUP_LABEL: Record<AppointmentKind, string> = {
  CONSULTATION: "Consultations",
  MENTORSHIP: "Mentorships",
  TRIAL: "Trials",
  WEBINAR: "Webinars",
  CLASS: "Classes",
};

const KIND_ORDER = Object.keys(KIND_GROUP_LABEL);

/** Done work reads latest first; everything else starts with what is next. */
export function defaultSort(bucket: ListBucket): ListSort {
  return bucket === "past" || bucket === "cancelled" ? "latest" : "soonest";
}

const timeOf = (vm: AppointmentVM) => filedAt(vm)?.getTime() ?? null;

/** Undated rows lead only where they need the viewer. All reads future first, then history. */
function byTime(
  vms: readonly AppointmentVM[],
  bucket: ListBucket,
  latest: boolean,
  now: Date,
): AppointmentVM[] {
  const nowMs = now.getTime();
  const undatedRank = bucket === "needsAction" && !latest ? -1 : 1;
  const rank = (t: number | null) => {
    if (t === null) return undatedRank;
    return bucket === "all" && !latest && t < nowMs ? 2 : 0;
  };
  return [...vms].sort((a, b) => {
    const ta = timeOf(a);
    const tb = timeOf(b);
    const byRank = rank(ta) - rank(tb);
    if (byRank !== 0 || ta === null || tb === null) return byRank;
    // History under All runs backwards from today.
    return latest || rank(ta) === 2 ? tb - ta : ta - tb;
  });
}

export function groupKeyOf(
  vm: AppointmentVM,
  group: ListGroup,
  zone: string,
): string {
  if (group === "type") return KIND_GROUP_LABEL[vm.kind];
  if (group === "person") {
    return vm.counterpart.audience ? "Your groups" : vm.counterpart.name;
  }
  // The viewer's calendar day, not the runtime's.
  const at = filedAt(vm);
  return at ? formatInViewerZone(at, zone, "yyyy-MM-dd") : "unscheduled";
}

interface SortOptions {
  bucket: ListBucket;
  sort: ListSort;
  /** Null for the table, which is one flat run of rows. */
  group: ListGroup | null;
  role: "expert" | "learner";
  zone: string;
  now: Date;
}

/** Groups stay contiguous across pages; the chosen sort orders the rows inside them. */
export function sortAppointments(
  vms: readonly AppointmentVM[],
  { bucket, sort, group, role, zone, now }: SortOptions,
): AppointmentVM[] {
  const chronological = sort === "soonest" || sort === "latest";
  const base = byTime(
    vms,
    bucket,
    sort === "latest" || (!chronological && defaultSort(bucket) === "latest"),
    now,
  );
  const compare: Partial<
    Record<ListSort, (a: AppointmentVM, b: AppointmentVM) => number>
  > = {
    person: (a, b) => a.counterpart.name.localeCompare(b.counterpart.name),
    plan: (a, b) => a.title.localeCompare(b.title),
    type: (a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind),
    status: (a, b) =>
      appointmentStatusChip(a, role).label.localeCompare(
        appointmentStatusChip(b, role).label,
      ),
  };
  const bySort = compare[sort];
  const sorted = bySort ? [...base].sort(bySort) : base;
  if (!group || (group === "day" && chronological)) return sorted;

  if (group === "day") {
    const days = [...new Set(base.map((vm) => groupKeyOf(vm, "day", zone)))];
    const dayOf = (vm: AppointmentVM) =>
      days.indexOf(groupKeyOf(vm, "day", zone));
    return sorted.sort((a, b) => dayOf(a) - dayOf(b));
  }
  const byGroup =
    group === "type"
      ? compare.type!
      : (a: AppointmentVM, b: AppointmentVM) =>
          groupKeyOf(a, group, zone).localeCompare(groupKeyOf(b, group, zone));
  return sorted.sort(byGroup);
}

/** The 1-based page the row is on, or null when the list does not hold it. */
export function pageHolding(
  rows: readonly AppointmentVM[],
  id: string,
  pageSize: number,
): number | null {
  const index = rows.findIndex((row) => row.id === id);
  return index < 0 ? null : Math.floor(index / pageSize) + 1;
}
