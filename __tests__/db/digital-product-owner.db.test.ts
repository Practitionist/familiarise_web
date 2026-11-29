/**
 * Digital product ownership on real Postgres: exactly one of consultant or
 * organisation owns a product (digital_product_single_owner), and only an
 * organisation's product may be other than PUBLIC (digital_product_org_visibility).
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import prisma from "../../lib/prisma";
import { seedHost } from "./booking/harness";

function product(data: Partial<Prisma.DigitalProductUncheckedCreateInput>) {
  return prisma.digitalProduct.create({
    data: {
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(0),
      ...data,
    },
    select: { id: true },
  });
}

function seedOrg() {
  return prisma.organization.create({
    data: { name: "Database tier org", slug: `db-tier-${randomUUID()}` },
    select: { id: true },
  });
}

describe("digital_product_single_owner", () => {
  it("takes a consultant or an organisation as the one owner", async () => {
    const host = await seedHost();
    const org = await seedOrg();
    await expect(
      product({ consultantProfileId: host.consultantProfileId }),
    ).resolves.toHaveProperty("id");
    await expect(product({ organizationId: org.id })).resolves.toHaveProperty(
      "id",
    );
  }, 30_000);

  it("refuses a product with no owner or with both", async () => {
    const host = await seedHost();
    const org = await seedOrg();
    await expect(product({})).rejects.toThrow(/digital_product_single_owner/);
    await expect(
      product({
        consultantProfileId: host.consultantProfileId,
        organizationId: org.id,
      }),
    ).rejects.toThrow(/digital_product_single_owner/);
  }, 30_000);

  it("refuses an update that leaves the product without an owner", async () => {
    const host = await seedHost();
    const { id } = await product({
      consultantProfileId: host.consultantProfileId,
    });
    await expect(
      prisma.digitalProduct.update({
        where: { id },
        data: { consultantProfileId: null },
      }),
    ).rejects.toThrow(/digital_product_single_owner/);
  }, 30_000);
});

describe("digital_product_org_visibility", () => {
  it("lets only an organisation's product be other than PUBLIC", async () => {
    const host = await seedHost();
    const org = await seedOrg();
    await expect(
      product({
        consultantProfileId: host.consultantProfileId,
        visibility: "PUBLIC",
      }),
    ).resolves.toHaveProperty("id");
    await expect(
      product({ organizationId: org.id, visibility: "ORG_ONLY" }),
    ).resolves.toHaveProperty("id");
    await expect(
      product({
        consultantProfileId: host.consultantProfileId,
        visibility: "ORG_ONLY",
      }),
    ).rejects.toThrow(/digital_product_org_visibility/);
  }, 30_000);
});
