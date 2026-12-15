import { formatRunningTime } from "@/lib/digital-products/constants";

/** A section as buyers see it: its title, listed in the product's section order. */
export interface ProductSectionHeading {
  id: string;
  title: string;
}

/** One block of a buyer's file list; `title` is null only for the unlabelled list of a product with no section shown. */
export interface FileGroup<F> {
  sectionId: string | null;
  title: string | null;
  files: F[];
}

/** The heading over files in no section, used only when a section is shown above them. */
export const UNSECTIONED_TITLE = "More files";

/**
 * Groups files under their sections, sections in the given order and files in
 * theirs. A section with no file is left out; files in no shown section come
 * last, headed "More files" only when a section is shown, else as one
 * unlabelled group equal to the whole list.
 */
export function groupFilesBySection<F extends { sectionId: string | null }>(
  sections: readonly ProductSectionHeading[],
  files: readonly F[],
): FileGroup<F>[] {
  const shown: FileGroup<F>[] = [];
  const placed = new Set<string>();
  for (const section of sections) {
    const inSection = files.filter((f) => f.sectionId === section.id);
    if (inSection.length === 0) continue;
    placed.add(section.id);
    shown.push({
      sectionId: section.id,
      title: section.title,
      files: inSection,
    });
  }
  if (shown.length === 0) {
    return [{ sectionId: null, title: null, files: [...files] }];
  }
  const rest = files.filter((f) => !f.sectionId || !placed.has(f.sectionId));
  return rest.length === 0
    ? shown
    : [...shown, { sectionId: null, title: UNSECTIONED_TITLE, files: rest }];
}

/** What a contents line counts of one file. */
export interface ContentsEntry {
  video: boolean;
  durationSeconds: number | null;
}

/** "4 videos · 1 h 12 min" for videos, "3 files" for any other. */
export function contentsLine(entries: readonly ContentsEntry[]): string {
  const videos = entries.filter((e) => e.video);
  if (videos.length === 0) {
    return `${entries.length} ${entries.length === 1 ? "file" : "files"}`;
  }
  const count = `${videos.length} ${videos.length === 1 ? "video" : "videos"}`;
  const total = formatRunningTime(
    videos.reduce((sum, v) => sum + (v.durationSeconds ?? 0), 0),
  );
  return total ? `${count} · ${total}` : count;
}
