/** What the organisation sells, from its plans and its products, as one list. */
import { DigitalProductStatus } from "@prisma/client";
import { z } from "zod";

import {
  getJson,
  orgApi,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";

const expert = z
  .object({ user: z.object({ name: z.string().nullable() }) })
  .nullable();
const paise = z.string().transform(Number);

const plan = z.object({
  id: z.string(),
  title: z.string(),
  pricePaise: paise,
  visibility: z.enum(["PUBLIC", "ORG_ONLY", "ORG_AND_PUBLIC"]),
  archivedAt: z.string().nullable(),
  expertProfile: expert,
});
const facts = z.object({
  state: z.enum(["on-sale", "untimed", "closed", "draft", "over"]),
  groups: z.number(),
  nextAt: z.string().nullable(),
  startsAt: z.string().nullable(),
  seatsTaken: z.number(),
  seats: z.number().nullable(),
  people: z.number(),
});
/** One webinar, or one group of a class. */
const run = z.object({
  id: z.string(),
  status: z.string(),
  startsAt: z.string().nullable(),
});
const oneToOne = plan.extend({ status: z.enum(["DRAFT", "PUBLISHED"]) });
const event = plan.extend({ facts });

const catalog = z.object({
  consultations: z.array(oneToOne),
  mentorships: z.array(oneToOne),
  webinars: z.array(event.extend({ webinars: z.array(run) })),
  classes: z.array(
    event.extend({
      totalSessions: z.number().nullish(),
      classes: z.array(run.extend({ sold: z.boolean() })),
    }),
  ),
});

const products = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      pricePaise: z.number(),
      status: z.nativeEnum(DigitalProductStatus),
      takenDownAt: z.string().nullable(),
      _count: z.object({ assets: z.number(), purchases: z.number() }),
    }),
  ),
});

export type OfferingKind =
  "webinar" | "class" | "product" | "consultation" | "mentorship";
export type OfferingState =
  | "on-sale"
  | "untimed"
  | "closed"
  | "draft"
  | "over"
  | "off-sale"
  | "taken-down";

export interface Offering {
  id: string;
  kind: OfferingKind;
  title: string;
  /** The expert who gives it; null for a product or when nobody is named. */
  expert: string | null;
  pricePaise: number;
  state: OfferingState;
  membersOnly: boolean;
  /** A webinar's or class's sessions and places. */
  facts: z.output<typeof facts> | null;
  sessions: number | null;
  /** Classes nobody has bought, whose times can still be set. */
  unsoldClassIds: string[];
  /** Each webinar or class group people were or can be on, for its list of who joined. */
  runs: { id: string; startsAt: string | null; cancelled: boolean }[];
  /** A product's files and buyers. */
  product: { files: number; buyers: number } | null;
}

export type SellablePlanKind = Exclude<OfferingKind, "product">;

const PLAN_KIND = {
  webinar: "WEBINAR",
  class: "CLASS",
  consultation: "CONSULTATION",
  mentorship: "MENTORSHIP",
} as const satisfies Record<SellablePlanKind, string>;

type Plan = z.output<typeof plan>;

function fromPlan(
  kind: SellablePlanKind,
  p: Plan,
  state: OfferingState,
  more: Partial<Offering> = {},
): Offering {
  return {
    id: p.id,
    kind,
    title: p.title,
    expert: p.expertProfile?.user.name ?? null,
    pricePaise: p.pricePaise,
    state: p.archivedAt ? "off-sale" : state,
    membersOnly: p.visibility === "ORG_ONLY",
    facts: null,
    sessions: null,
    unsoldClassIds: [],
    runs: [],
    product: null,
    ...more,
  };
}

const startOf = (r: { startsAt: string | null }) =>
  r.startsAt ? Date.parse(r.startsAt) : Number.MAX_SAFE_INTEGER;

/** Nobody was ever on a draft. The earliest comes first, then one without a time, then the cancelled ones. */
const runsOf = (runs: z.output<typeof run>[]): Offering["runs"] =>
  runs
    .filter((r) => r.status !== "DRAFT")
    .map(({ id, startsAt, status }) => ({
      id,
      startsAt,
      cancelled: status === "CANCELLED",
    }))
    .sort(
      (a, b) =>
        Number(a.cancelled) - Number(b.cancelled) || startOf(a) - startOf(b),
    );

const oneToOneState = (p: { status: "DRAFT" | "PUBLISHED" }): OfferingState =>
  p.status === "DRAFT" ? "draft" : "on-sale";

export const offeringsKey = (orgId: string) =>
  ["org-offerings", orgId] as const;

export async function fetchPlans(orgId: string): Promise<Offering[]> {
  const read = await getJson(
    orgApi(orgId, "catalog?includeArchived=true"),
    catalog,
  );
  return [
    ...read.webinars.map((w) =>
      fromPlan("webinar", w, w.facts.state, {
        facts: w.facts,
        runs: runsOf(w.webinars),
      }),
    ),
    ...read.classes.map((c) =>
      fromPlan("class", c, c.facts.state, {
        facts: c.facts,
        sessions: c.totalSessions ?? null,
        runs: runsOf(c.classes),
        unsoldClassIds: c.archivedAt
          ? []
          : c.classes
              .filter(
                (g) =>
                  !g.sold && (g.status === "DRAFT" || g.status === "SCHEDULED"),
              )
              .map((g) => g.id),
      }),
    ),
    ...read.consultations.map((c) =>
      fromPlan("consultation", c, oneToOneState(c)),
    ),
    ...read.mentorships.map((m) => fromPlan("mentorship", m, oneToOneState(m))),
  ];
}

function productState(p: {
  status: DigitalProductStatus;
  takenDownAt: string | null;
}): OfferingState {
  if (p.takenDownAt) return "taken-down";
  if (p.status === "PUBLISHED") return "on-sale";
  return p.status === "DRAFT" ? "draft" : "off-sale";
}

export async function fetchProducts(orgId: string): Promise<Offering[]> {
  const read = await getJson(orgApi(orgId, "digital-products"), products);
  return read.data.map((p) => ({
    id: p.id,
    kind: "product",
    title: p.title,
    expert: null,
    pricePaise: p.pricePaise,
    state: productState(p),
    membersOnly: false,
    facts: null,
    sessions: null,
    unsoldClassIds: [],
    runs: [],
    product: { files: p._count.assets, buyers: p._count.purchases },
  }));
}

/** Takes an offering off sale, or puts it back; people who have it keep it. */
export async function setOnSale(
  orgId: string,
  offering: Pick<Offering, "id" | "kind">,
  onSale: boolean,
): Promise<void> {
  if (offering.kind === "product") {
    await sendJson(
      `/api/digital-products/${encodeURIComponent(offering.id)}/${onSale ? "publish" : "archive"}`,
      "POST",
    );
    return;
  }
  await sendJson(
    orgApi(orgId, onSale ? "catalog?restore=true" : "catalog"),
    "DELETE",
    { kind: PLAN_KIND[offering.kind], planIds: [offering.id] },
  );
}
