/**
 * @vitest-environment node
 */

/**
 * The public expert profile reads only plans a buyer can purchase, never
 * returns a strike or reliability figure at any depth, and says whether a
 * certification has a document on file without ever reading its path.
 */
import { describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";

type Select = Record<string, unknown>;
type DmmfField = {
  name: string;
  kind: string;
  type: string;
  isList?: boolean;
};
const MODELS = new Map(
  (
    Prisma.dmmf.datamodel.models as unknown as {
      name: string;
      fields: DmmfField[];
    }[]
  ).map((m) => [m.name, m.fields]),
);

/** Public catalogue models the reader may take whole; any other wholesale relation carries private facts. */
const PUBLIC_WHOLESALE = new Set([
  // The profile's own public sections and taxonomy.
  "WorkExperience",
  "Education",
  "Certification",
  "ExpertiseDomain",
  "ExpertiseSubDomain",
  "ExpertiseTag",
  // The buy surface and the published calendar.
  "ConsultationPlan",
  "MentorshipPlan",
  "MentorshipContent",
  "WebinarPlan",
  "ClassPlan",
  "AvailabilityWindowWeekly",
  "AvailabilityWindowCustom",
]);
/** What a wholesale read of any other model stands in for: the expert's private record. */
const PRIVATE_FACTS = { reliabilityStrikes: 2, strikeCount: 2 };

function scalarRow(model: string): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const f of MODELS.get(model) ?? []) {
    if (f.kind !== "object") row[f.name] = `${f.name}-value`;
  }
  return PUBLIC_WHOLESALE.has(model) ? row : { ...row, ...PRIVATE_FACTS };
}

/**
 * What Prisma would return: a `select` names its keys; an `include`, a bare
 * `relation: true` or a relation with no `select` returns the model's whole
 * scalar row, one row per list relation.
 */
function project(
  model: string,
  spec: Select | undefined,
  wholesale: boolean,
): Record<string, unknown> {
  const fields = MODELS.get(model) ?? [];
  const row: Record<string, unknown> = wholesale ? scalarRow(model) : {};
  for (const [key, inner] of Object.entries(spec ?? {})) {
    if (!inner) continue;
    if (key === "_count") {
      const counted = ((inner as { select?: Select }).select ?? {}) as Select;
      row[key] = Object.fromEntries(Object.keys(counted).map((k) => [k, 1]));
      continue;
    }
    const field = fields.find((f) => f.name === key);
    if (!field || field.kind !== "object") {
      row[key] = `${key}-value`;
      continue;
    }
    const nested = (inner === true ? {} : inner) as {
      select?: Select;
      include?: Select;
      orderBy?: unknown;
      where?: unknown;
    };
    const child = nested.select
      ? project(field.type, nested.select, false)
      : project(field.type, nested.include, true);
    // This DMMF omits `isList`; list-only arguments mark a list relation.
    const list = field.isList ?? ("orderBy" in nested || "where" in nested);
    row[key] = list ? [child] : child;
  }
  return row;
}

const findUnique = vi.hoisted(() =>
  vi.fn(async (args: { select: Select }) =>
    project("ExpertProfile", args.select, false),
  ),
);
const certificationFindMany = vi.hoisted(() =>
  vi.fn(async (_args: unknown) => [{ id: "id-value" }]),
);
vi.mock("@/lib/prisma", () => ({
  __esModule: true,
  default: {
    expertProfile: {
      findUnique: (args: { select: Select }) => findUnique(args),
    },
    certification: {
      findMany: (args: unknown) => certificationFindMany(args),
    },
  },
}));
// Next's server React provides `cache`; the test's React 18 build does not.
vi.mock("react", async () => ({
  ...(await vi.importActual<typeof import("react")>("react")),
  cache: <T>(fn: T) => fn,
}));
vi.mock("@/lib/booking/plan-demand", () => ({
  planClientsFull: vi.fn(async () => false),
}));

import { getConsultantDetail } from "@/lib/data/consultant-detail";

/** Every key in a value, at any depth. */
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) => [
    key,
    ...keysOf(inner),
  ]);
}

it("the fixture would expose a relation read whole", () => {
  expect(keysOf(project("ExpertProfile", { user: true }, false))).toContain(
    "reliabilityStrikes",
  );
  expect(
    keysOf(project("ExpertProfile", { user: { select: { id: true } } }, false)),
  ).not.toContain("reliabilityStrikes");
});

it("returns no strike or reliability key at any depth", async () => {
  const detail = await getConsultantDetail(
    "0190a000-0000-7000-8000-000000000001",
  );
  expect(detail).not.toBeNull();
  const keys = keysOf(detail);
  expect(keys).toContain("webinarPlans");
  expect(keys.filter((key) => /strike|reliab/i.test(key))).toEqual([]);
});

it("lists only plans a buyer can purchase", async () => {
  await getConsultantDetail("0190a000-0000-7000-8000-000000000002");
  const select = findUnique.mock.calls.at(-1)![0].select as Record<
    string,
    { where: unknown; include?: { classes?: { where: unknown } } }
  >;
  const publicLive = {
    visibility: { in: ["PUBLIC", "ORG_AND_PUBLIC"] },
    archivedAt: null,
  };
  const published = { ...publicLive, status: "PUBLISHED" };
  expect(select.consultationPlans.where).toEqual(published);
  expect(select.mentorshipPlans.where).toEqual(published);
  expect(select.webinarPlans.where).toEqual(publicLive);
  expect(select.classPlans.where).toEqual(publicLive);
  // Each class plan shows only its next batch still to start.
  expect(select.classPlans.include?.classes?.where).toMatchObject({
    status: "SCHEDULED",
    schedulingPeriodStartsAt: { gt: expect.any(Date) },
  });
});

describe("certificate files on the public profile", () => {
  it("the fixture would expose the file columns of a certification read whole", () => {
    expect(
      keysOf(
        project(
          "ExpertProfile",
          { user: { select: { certifications: { orderBy: {} } } } },
          false,
        ),
      ),
    ).toContain("fileStoragePath");
  });

  it("carries a documentOnFile boolean and no file column, and reads filed ids only", async () => {
    certificationFindMany.mockClear();
    const detail = await getConsultantDetail(
      "0190a000-0000-7000-8000-000000000003",
    );
    const certifications = detail!.user.certifications;
    expect(certifications).toHaveLength(1);
    expect(certifications[0].documentOnFile).toBe(true);
    expect(keysOf(detail).filter((key) => /^file/.test(key))).toEqual([]);
    expect(JSON.stringify(detail)).not.toContain("fileStoragePath");
    expect(certificationFindMany).toHaveBeenCalledWith({
      where: { userId: "userId-value", fileStoragePath: { not: null } },
      select: { id: true },
    });
    certificationFindMany.mockResolvedValueOnce([]);
    const unfiled = await getConsultantDetail(
      "0190a000-0000-7000-8000-000000000004",
    );
    expect(unfiled!.user.certifications[0].documentOnFile).toBe(false);
  });

  it("selects the cover image and intro video columns", async () => {
    await getConsultantDetail("0190a000-0000-7000-8000-000000000005");
    const select = findUnique.mock.calls.at(-1)![0].select;
    expect(select).toMatchObject({
      coverImagePath: true,
      videoIntroPath: true,
      videoIntroDurationSeconds: true,
      videoIntroUrl: true,
    });
  });
});

it("loads only the custom dates that have not ended, on the read's one clock", async () => {
  await getConsultantDetail("0190a000-0000-7000-8000-000000000004");
  const select = findUnique.mock.calls.at(-1)![0].select as {
    availabilityWindowsWeekly: unknown;
    availabilityWindowsCustom: { where: { endsAt: { gt: Date } } };
    classPlans: {
      include: {
        classes: { where: { schedulingPeriodStartsAt: { gt: Date } } };
      };
    };
  };
  expect(select.availabilityWindowsWeekly).toBe(true);
  expect(select.availabilityWindowsCustom).toEqual({
    where: { endsAt: { gt: expect.any(Date) } },
  });
  expect(select.availabilityWindowsCustom.where.endsAt.gt).toBe(
    select.classPlans.include.classes.where.schedulingPeriodStartsAt.gt,
  );
});
