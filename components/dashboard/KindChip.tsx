import {
  LIBRARY_KIND_LABEL,
  type LibraryKind,
} from "@/lib/library/library-query";

/** Names a booking's type beside its title. */
export function KindChip({ kind }: Readonly<{ kind: LibraryKind }>) {
  return (
    <span className="inline-flex shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
      {LIBRARY_KIND_LABEL[kind]}
    </span>
  );
}
