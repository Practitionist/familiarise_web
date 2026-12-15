import {
  contentsLine,
  type ContentsEntry,
} from "@/lib/digital-products/sections";

/** A section's title over its files, with what it holds ("3 videos · 42 min"). */
export function FileSectionHeading({
  title,
  entries,
}: Readonly<{ title: string; entries: readonly ContentsEntry[] }>) {
  return (
    <h3 className="flex flex-wrap items-baseline justify-between gap-x-2 text-sm font-medium">
      <span className="min-w-0 break-words">{title}</span>
      <span className="text-xs font-normal text-muted-foreground">
        {contentsLine(entries)}
      </span>
    </h3>
  );
}
