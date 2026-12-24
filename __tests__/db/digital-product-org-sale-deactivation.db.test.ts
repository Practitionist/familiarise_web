/**
 * An organisation's sale against its deactivation on real Postgres. Under the
 * product lock the sale holds the organisation row with a same-value swap
 * (`lockDeliverableDigitalProduct`): a deactivation that commits first, or
 * while the sale waits on the row, leaves the sale NOT_SELLING with nothing
 * written; a sale that commits first makes a Serializable deactivation whose
 * snapshot predates it fail with a serialization error, so its retry counts the sale.
 * The free path inserts the claim; the paid path claims its PENDING purchase.
 * An organisation-only claim also holds the claimer's ACTIVE membership row, so
 * a removal committed first, or in flight, refuses it, and a removal that reads
 * before a claim commits fails to serialize and its retry leaves the entitlement.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma, { type Tx } from "../../lib/prisma";
import { lockDeliverableDigitalProduct } from "../../lib/digital-products/product-lock";
import { recheckFreeClaimTx } from "../../lib/digital-products/sale";
import {
  transitionMembership,
  transitionOrganization,
} from "../../lib/enterprise/transitions";
import { seedConsultee } from "./booking/harness";
import { learnerSeat } from "./seed";

const TX = { timeout: 20_000 } as const;

beforeAll(() => {
  process.env.ENABLE_HOST_ORGS = "true";
});

async function seedSellingProduct(pricePaise: number) {
  const org = await prisma.organization.create({
    data: {
      name: "Database tier seller",
      slug: `db-tier-${randomUUID()}`,
      status: "ACTIVE",
      canHost: true,
    },
    select: { id: true },
  });
  const product = await prisma.digitalProduct.create({
    data: {
      organizationId: org.id,
      title: "Database tier product",
      slug: `db-tier-${randomUUID()}`,
      description: "A product for the database tier.",
      category: "DOCUMENT",
      pricePaise: BigInt(pricePaise),
      status: "PUBLISHED",
      publishedAt: new Date(),
    },
    select: { id: true },
  });
  await prisma.digitalProductAsset.create({
    data: {
      productId: product.id,
      storageKey: `products/${product.id}/${randomUUID()}.pdf`,
      originalName: "Guide.pdf",
      mimeType: "application/pdf",
      sizeBytes: BigInt(1024),
      status: "VERIFIED",
      verifiedAt: new Date(),
    },
  });
  const { userId: buyerId } = await seedConsultee();
  return { orgId: org.id, productId: product.id, buyerId };
}

type Seeded = Awaited<ReturnType<typeof seedSellingProduct>>;

/** The free claim's transaction, as the claim route runs it. */
function freeClaim(s: Seeded, afterLock?: () => Promise<void>) {
  return prisma.$transaction(async (tx) => {
    const deliverable = await lockDeliverableDigitalProduct(tx, s.productId);
    if (afterLock) await afterLock();
    if (deliverable !== "DELIVERABLE") return deliverable;
    await tx.digitalProductPurchase.create({
      data: {
        productId: s.productId,
        buyerId: s.buyerId,
        amountPaise: BigInt(0),
        status: "SUCCEEDED",
      },
    });
    return "CLAIMED" as const;
  }, TX);
}

/** The paid capture's order of steps: the product lock and seller hold, then the purchase CAS. */
function paidSettle(
  s: Seeded,
  purchaseId: string,
  afterLock?: () => Promise<void>,
) {
  return prisma.$transaction(async (tx) => {
    const deliverable = await lockDeliverableDigitalProduct(tx, s.productId);
    if (afterLock) await afterLock();
    if (deliverable !== "DELIVERABLE") return deliverable;
    const claimed = await tx.digitalProductPurchase.updateMany({
      where: { id: purchaseId, status: "PENDING" },
      data: { status: "SUCCEEDED" },
    });
    return claimed.count === 1 ? ("SETTLED" as const) : ("LOST" as const);
  }, TX);
}

function pendingPurchase(s: Seeded) {
  return prisma.digitalProductPurchase.create({
    data: {
      productId: s.productId,
      buyerId: s.buyerId,
      gatewayOrderId: `order_${randomUUID()}`,
      amountPaise: BigInt(59_000),
      status: "PENDING",
    },
    select: { id: true },
  });
}

/** A Serializable deactivation that reads its obligations, then writes the organisation row. */
function deactivate(
  orgId: string,
  between?: (tx: Tx) => Promise<void>,
): Promise<number> {
  return prisma.$transaction(
    async (tx) => {
      const sold = await tx.digitalProductPurchase.count({
        where: { product: { organizationId: orgId }, status: "SUCCEEDED" },
      });
      if (between) await between(tx);
      await transitionOrganization(tx, {
        where: { id: orgId },
        to: "DEACTIVATED",
      });
      return sold;
    },
    { ...TX, isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** A deactivation that has written the organisation row and holds it until released. */
function heldDeactivation(orgId: string) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let written!: () => void;
  const wrote = new Promise<void>((r) => (written = r));
  const done = prisma.$transaction(async (tx) => {
    await transitionOrganization(tx, {
      where: { id: orgId },
      to: "DEACTIVATED",
    });
    written();
    await held;
  }, TX);
  return { wrote, release, done };
}

function serializationFailure(error: unknown): boolean {
  return (
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2034") ||
    /could not serialize|40001/i.test(String(error))
  );
}

describe("a free claim against the organisation's deactivation", () => {
  it("refuses the claim when the deactivation commits first, and when it commits while the claim waits on the row", async () => {
    const first = await seedSellingProduct(0);
    await deactivate(first.orgId);
    await expect(freeClaim(first)).resolves.toBe("NOT_SELLING");

    const racing = await seedSellingProduct(0);
    const deactivation = heldDeactivation(racing.orgId);
    await deactivation.wrote;
    const claim = freeClaim(racing);
    setTimeout(deactivation.release, 300);
    await deactivation.done;
    await expect(claim).resolves.toBe("NOT_SELLING");

    await expect(
      prisma.digitalProductPurchase.count({
        where: { productId: { in: [first.productId, racing.productId] } },
      }),
    ).resolves.toBe(0);
  }, 30_000);

  it("fails a Serializable deactivation whose snapshot predates a claim that committed first", async () => {
    const s = await seedSellingProduct(0);
    let snapshotTaken!: () => void;
    const snapshot = new Promise<void>((r) => (snapshotTaken = r));
    let claimDone!: () => void;
    const claimCommitted = new Promise<void>((r) => (claimDone = r));

    const deactivation = deactivate(s.orgId, async () => {
      snapshotTaken();
      await claimCommitted;
    });
    await snapshot;
    await expect(freeClaim(s)).resolves.toBe("CLAIMED");
    claimDone();

    const outcome = await deactivation.then(
      () => "committed",
      (error: unknown) => (serializationFailure(error) ? "conflict" : error),
    );
    expect(outcome).toBe("conflict");
    // The retry reads the claim.
    await expect(deactivate(s.orgId)).resolves.toBe(1);
  }, 30_000);
});

describe("a paid capture against the organisation's deactivation", () => {
  it("refunds rather than settles when the deactivation commits first, or while the capture waits on the row", async () => {
    const first = await seedSellingProduct(59_000);
    const firstPurchase = await pendingPurchase(first);
    await deactivate(first.orgId);
    await expect(paidSettle(first, firstPurchase.id)).resolves.toBe(
      "NOT_SELLING",
    );

    const racing = await seedSellingProduct(59_000);
    const racingPurchase = await pendingPurchase(racing);
    const deactivation = heldDeactivation(racing.orgId);
    await deactivation.wrote;
    const settle = paidSettle(racing, racingPurchase.id);
    setTimeout(deactivation.release, 300);
    await deactivation.done;
    await expect(settle).resolves.toBe("NOT_SELLING");

    const rows = await prisma.digitalProductPurchase.findMany({
      where: { id: { in: [firstPurchase.id, racingPurchase.id] } },
      select: { status: true },
    });
    expect(rows.map((r) => r.status)).toEqual(["PENDING", "PENDING"]);
  }, 30_000);

  it("fails a Serializable deactivation whose snapshot predates a capture that settled first", async () => {
    const s = await seedSellingProduct(59_000);
    const purchase = await pendingPurchase(s);
    let snapshotTaken!: () => void;
    const snapshot = new Promise<void>((r) => (snapshotTaken = r));
    let settleDone!: () => void;
    const settleCommitted = new Promise<void>((r) => (settleDone = r));

    const deactivation = deactivate(s.orgId, async () => {
      snapshotTaken();
      await settleCommitted;
    });
    await snapshot;
    await expect(paidSettle(s, purchase.id)).resolves.toBe("SETTLED");
    settleDone();

    const outcome = await deactivation.then(
      () => "committed",
      (error: unknown) => (serializationFailure(error) ? "conflict" : error),
    );
    expect(outcome).toBe("conflict");
    await expect(deactivate(s.orgId)).resolves.toBe(1);
  }, 30_000);
});

/** A free organisation-only product and a buyer who is an ACTIVE member of its organisation. */
async function seedOrgOnlyClaim() {
  const s = await seedSellingProduct(0);
  await prisma.digitalProduct.update({
    where: { id: s.productId },
    data: { visibility: "ORG_ONLY" },
  });
  const membership = await prisma.orgMembership.create({
    data: {
      userId: s.buyerId,
      organizationId: s.orgId,
      role: "MEMBER",
      ...(await learnerSeat(s.buyerId)),
      status: "ACTIVE",
    },
    select: { id: true },
  });
  return { ...s, orgMembershipId: membership.id };
}

type OrgOnlySeeded = Awaited<ReturnType<typeof seedOrgOnlyClaim>>;

/** The claim route's transaction: product lock and seller hold, the re-check with its membership hold, then the insert. */
function orgOnlyClaim(s: OrgOnlySeeded, afterRecheck?: () => Promise<void>) {
  return prisma.$transaction(async (tx) => {
    const deliverable = await lockDeliverableDigitalProduct(tx, s.productId);
    if (deliverable !== "DELIVERABLE") return deliverable;
    const open = await recheckFreeClaimTx(tx, s.productId, s.buyerId);
    if (afterRecheck) await afterRecheck();
    if (open !== "OPEN") return open;
    await tx.digitalProductPurchase.create({
      data: {
        productId: s.productId,
        buyerId: s.buyerId,
        amountPaise: BigInt(0),
        status: "SUCCEEDED",
      },
    });
    return "CLAIMED" as const;
  }, TX);
}

/** A Serializable removal as `removeMember` runs it: read the row, then move it to REMOVED. */
function removeMembership(s: OrgOnlySeeded, afterRead?: () => Promise<void>) {
  return prisma.$transaction(
    async (tx) => {
      await tx.orgMembership.findFirst({
        where: { id: s.orgMembershipId, organizationId: s.orgId },
      });
      if (afterRead) await afterRead();
      await transitionMembership(tx, {
        where: { id: s.orgMembershipId, organizationId: s.orgId },
        to: "REMOVED",
      });
    },
    { ...TX, isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

/** A removal that has written the membership row and holds it until released. */
function heldRemoval(s: OrgOnlySeeded) {
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let written!: () => void;
  const wrote = new Promise<void>((r) => (written = r));
  const done = prisma.$transaction(async (tx) => {
    await transitionMembership(tx, {
      where: { id: s.orgMembershipId, organizationId: s.orgId },
      to: "REMOVED",
    });
    written();
    await held;
  }, TX);
  return { wrote, release, done };
}

describe("an organisation-only free claim against the claimer's removal", () => {
  it("refuses the claim when the removal commits first, and when it commits while the claim waits on the membership row", async () => {
    const first = await seedOrgOnlyClaim();
    await removeMembership(first);
    await expect(orgOnlyClaim(first)).resolves.toBe("ORG_MEMBERSHIP_REQUIRED");

    const racing = await seedOrgOnlyClaim();
    const removal = heldRemoval(racing);
    await removal.wrote;
    const claim = orgOnlyClaim(racing);
    setTimeout(removal.release, 300);
    await removal.done;
    await expect(claim).resolves.toBe("ORG_MEMBERSHIP_REQUIRED");

    await expect(
      prisma.digitalProductPurchase.count({
        where: { productId: { in: [first.productId, racing.productId] } },
      }),
    ).resolves.toBe(0);
  }, 30_000);

  it("keeps a claim that commits first: the removal waits on the held row, fails to serialize, and its retry removes the member", async () => {
    const s = await seedOrgOnlyClaim();
    let removalRead!: () => void;
    const read = new Promise<void>((r) => (removalRead = r));
    let removal!: Promise<unknown>;

    const claim = orgOnlyClaim(s, async () => {
      removal = removeMembership(s, async () => removalRead()).then(
        () => "committed",
        (error: unknown) => (serializationFailure(error) ? "conflict" : error),
      );
      await read;
      // The removal's write now waits on the membership row this claim holds.
      await new Promise((r) => setTimeout(r, 300));
    });
    await expect(claim).resolves.toBe("CLAIMED");
    await expect(removal).resolves.toBe("conflict");

    await removeMembership(s);
    await expect(
      prisma.orgMembership.findUnique({
        where: { id: s.orgMembershipId },
        select: { status: true },
      }),
    ).resolves.toEqual({ status: "REMOVED" });
    await expect(
      prisma.digitalProductPurchase.count({
        where: { productId: s.productId, status: "SUCCEEDED" },
      }),
    ).resolves.toBe(1);
  }, 30_000);
});
