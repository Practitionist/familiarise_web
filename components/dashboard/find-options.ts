import type { BackofficeTree } from "@/lib/backoffice/capability";
import { traceHref } from "@/lib/backoffice/entity-trace-types";
import type { LookupResult } from "@/lib/backoffice/lookup-query";

/** One row of Find's list: a record the lookup found, its trace, or a page. */
export interface FindOption {
  key: string;
  label: string;
  detail?: string;
  group: string;
  href: string;
}

/** A found record's trace, listed after the records themselves. */
export function traceOptions(
  records: LookupResult[],
  tree: BackofficeTree | undefined,
): FindOption[] {
  if (!tree) return [];
  return records.flatMap((r) =>
    r.trace
      ? [
          {
            key: `trace:${r.kind}:${r.id}`,
            label: "Open in Trace",
            detail: r.title,
            group: "Trace",
            href: traceHref(`/dashboard/${tree}`, r.trace.kind, r.trace.id),
          },
        ]
      : [],
  );
}
