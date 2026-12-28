"use client";

export interface ActiveFilter {
  key: string;
  label: string;
  value: string;
}

interface FilterChipsProps {
  filters: ActiveFilter[];
  onRemove: (key: string) => void;
  onClearAll: () => void;
}

const FOCUS =
  "focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-page-deep";

export default function FilterChips({
  filters,
  onRemove,
  onClearAll,
}: Readonly<FilterChipsProps>) {
  if (filters.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {filters.map((filter) => (
        <button
          key={filter.key}
          type="button"
          onClick={() => onRemove(filter.key)}
          className={`inline-flex min-h-11 items-center gap-1.5 rounded-full bg-page-soft px-4 text-sm font-semibold text-zinc-950 hover:opacity-80 ${FOCUS}`}
        >
          <span className="font-normal">{filter.label}:</span>
          {filter.value}
          <span aria-hidden="true">×</span>
          <span className="sr-only">, remove filter</span>
        </button>
      ))}
      <button
        type="button"
        onClick={onClearAll}
        className={`min-h-11 px-2 text-sm font-bold underline underline-offset-4 ${FOCUS}`}
      >
        Clear all
      </button>
    </div>
  );
}
