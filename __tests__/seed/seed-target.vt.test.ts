import { describe, expect, it } from "vitest";
import {
  PRODUCTION_PROJECT_REF,
  seedTargetRefusal,
} from "../../prisma/seedFiles/seed-target";

const DEV = "abcdefghijklmnopqrst";
const pooler = (ref: string) =>
  `postgresql://postgres.${ref}:pw@aws-1-ap-south-1.pooler.supabase.com:5432/postgres`;

describe("seedTargetRefusal", () => {
  it("refuses the production project even when it is confirmed", () => {
    const url = pooler(PRODUCTION_PROJECT_REF);
    expect(seedTargetRefusal(url, PRODUCTION_PROJECT_REF)).toMatch(
      /production/,
    );
    expect(
      seedTargetRefusal(url, "aws-1-ap-south-1.pooler.supabase.com"),
    ).toMatch(/production/);
  });

  it("refuses the production project behind a fully qualified host with a trailing dot", () => {
    const direct = `postgresql://postgres:pw@db.${PRODUCTION_PROJECT_REF}.supabase.co.:5432/postgres`;
    expect(
      seedTargetRefusal(direct, `db.${PRODUCTION_PROJECT_REF}.supabase.co.`),
    ).toMatch(/production/);
    const shared = pooler(PRODUCTION_PROJECT_REF).replace(".com:", ".com.:");
    expect(
      seedTargetRefusal(shared, "aws-1-ap-south-1.pooler.supabase.com."),
    ).toMatch(/production/);
  });

  it("asks for the project ref on a shared pooler host, not the host", () => {
    expect(
      seedTargetRefusal(pooler(DEV), "aws-1-ap-south-1.pooler.supabase.com"),
    ).toMatch(/project ref/);
    expect(seedTargetRefusal(pooler(DEV), DEV)).toBeNull();
  });

  it("keeps the host confirmation for a local database", () => {
    const url = "postgresql://postgres:postgres@localhost:5432/ci";
    expect(seedTargetRefusal(url, "localhost")).toBeNull();
    expect(seedTargetRefusal(url, undefined)).toMatch(/host/);
  });

  it("refuses a URL that does not name one database", () => {
    expect(seedTargetRefusal(undefined, "x")).toMatch(/missing/);
    expect(
      seedTargetRefusal(
        "postgresql://u:p@localhost:5432/ci?host=elsewhere",
        "localhost",
      ),
    ).toMatch(/missing/);
  });
});
