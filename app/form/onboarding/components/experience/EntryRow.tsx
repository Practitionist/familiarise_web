import { Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** An entry is its own card in onboarding, and a ruled row (`rows`) inside a settings panel. */
export const entryListClass = (rows: boolean) =>
  rows ? "divide-y divide-border" : "space-y-3";
export const entryClass = (rows: boolean) =>
  rows
    ? "flex flex-wrap items-start gap-4 px-4 py-3 sm:flex-nowrap sm:px-5"
    : "flex flex-wrap items-start gap-4 rounded-lg border bg-card p-4 sm:flex-nowrap";

/** Edit and Delete for one entry, always visible so touch and keyboard reach them. */
export function EntryActions({
  name,
  onEdit,
  onDelete,
}: Readonly<{ name: string; onEdit: () => void; onDelete: () => void }>) {
  return (
    <div className="ml-auto flex shrink-0 gap-1">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-10 w-10"
        onClick={onEdit}
        aria-label={`Edit ${name}`}
      >
        <Pencil className="h-4 w-4" aria-hidden />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        className="h-10 w-10 text-destructive hover:text-destructive"
        onClick={onDelete}
        aria-label={`Delete ${name}`}
      >
        <Trash2 className="h-4 w-4" aria-hidden />
      </Button>
    </div>
  );
}
