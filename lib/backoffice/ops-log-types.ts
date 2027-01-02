import type { TargetRef } from "./money-list-schemas";

/** One audit row as the Audit log page and its API twin return it. */
export interface OpsLogRow {
  id: string;
  createdAt: string;
  actorUserId: string | null;
  actorName: string | null;
  actorRole: string;
  surface: string;
  action: string;
  targetKind: string;
  targetId: string;
  /** The person and booking behind the target; null for a kind that names neither. */
  target: TargetRef | null;
  reason: string;
  before: unknown;
  after: unknown;
}

export interface OpsLogPage {
  rows: OpsLogRow[];
  total: number;
  /** What the listed staff refunds add up to; null on any other list, and when there are too many to add. */
  refundPaise: number | null;
  page: number;
  pageSize: number;
  /** When the page was read, so a seeded snapshot ages honestly. */
  fetchedAt: string;
}

/** The values the log holds for the viewer's rows, as the filter selects offer them. */
export interface OpsLogFilterOptions {
  actions: string[];
  targetKinds: string[];
}

/** An operator the actor filter can name. */
export interface OpsLogOperator {
  id: string;
  name: string | null;
}
