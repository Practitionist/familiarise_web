/** Shared shapes for the org catalog surface. */

export type Kind = "CONSULTATION" | "MENTORSHIP" | "WEBINAR" | "CLASS";

/** Row as the API returns it — `pricePaise` is a paise string (BigInt on the wire). */
export interface CatalogRow {
  id: string;
  title: string;
  pricePaise: string;
  visibility: "PUBLIC" | "ORG_ONLY" | "ORG_AND_PUBLIC";
  /** A webinar's or class's seats; a 1:1 plan has none. */
  maxParticipants?: number;
  expertProfileId: string | null;
  expertName?: string | null;
  expertProfile?: {
    id: string;
    userId?: string;
    user?: { name?: string | null; email?: string | null } | null;
  } | null;
  topics?: Array<{ id?: string; name?: string } | string>;
  topicsCount?: number;
  _count?: { topics?: number };
  isDraft?: boolean;
  status?: string | null;
  webinars?: Array<{ status?: string | null }>;
  classes?: Array<{ id?: string; status?: string | null; sold?: boolean }>;
  archivedAt: string | null;
}

export interface CatalogResponse {
  consultations: CatalogRow[];
  mentorships: CatalogRow[];
  webinars: CatalogRow[];
  classes: CatalogRow[];
}
