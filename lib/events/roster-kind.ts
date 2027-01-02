/** A roster page's `[eventType]` segment, and the API segment it reads. */
export type GroupEventKind = "webinar" | "class";

const KIND_OF_SEGMENT = new Map<string, GroupEventKind>([
  ["webinars", "webinar"],
  ["classes", "class"],
]);

/** Null for any other segment: only webinars and classes have a roster. */
export const rosterKindOf = (segment: string): GroupEventKind | null =>
  KIND_OF_SEGMENT.get(segment) ?? null;
