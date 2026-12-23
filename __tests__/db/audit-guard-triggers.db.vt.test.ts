/**
 * The audit-table guard triggers on real Postgres. Every case writes real rows
 * in a transaction that rolls back; a refused statement runs behind a savepoint
 * so the transaction survives it. Writers and delete paths each trigger allows
 * are cited in prisma/sql/check-constraints.sql.
 */
import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Tx } from "../../lib/prisma";
import { createTdsRates } from "../../prisma/seedFiles/15a-create-tds-rates";
import { inRolledBackTransaction } from "./rollback-harness";

const YEAR_MS = 365 * 86_400_000;
const yearsAgo = (years: number) => new Date(Date.now() - years * YEAR_MS);

/** Runs `statement` behind a savepoint and expects the guard to refuse it. */
async function refused(tx: Tx, statement: () => Promise<unknown>, op: string) {
  await tx.$executeRawUnsafe("SAVEPOINT guard");
  await expect(statement()).rejects.toThrow(
    new RegExp(`append-only \\(${op} refused\\)`),
  );
  await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT guard");
}

const txCase = async (tx: Tx) => {
  const userId = await txUser(tx);
  return tx.supportCase.create({
    data: {
      referenceNumber: `DB-${randomUUID().slice(0, 12)}`,
      title: "Database tier request",
      description: "Opened by the database tier",
      category: "GENERAL",
      requesterUserId: userId,
      submitterUserId: userId,
    },
  });
};

const txUser = async (tx: Tx) => {
  const id = randomUUID();
  await tx.user.create({
    data: { id, name: "Guard", email: `${id}@db-tier.example.invalid` },
  });
  return id;
};

describe("OpsActionLog", () => {
  const row = (
    tx: Tx,
    data: Partial<Prisma.OpsActionLogUncheckedCreateInput> = {},
  ) =>
    tx.opsActionLog.create({
      data: {
        actorRole: "ADMIN",
        surface: "refunds.manage",
        action: "REFUND_INITIATED",
        targetKind: "Payment",
        targetId: randomUUID(),
        reason: "Database tier",
        before: { status: "SUCCEEDED" },
        after: { status: "REQUESTED" },
        ...data,
      },
    });

  it("lets the settle writers rewrite `after` and nothing else", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await row(tx);
        await tx.opsActionLog.update({
          where: { id },
          data: { after: { status: "SUCCEEDED" } },
        });
        const change = (data: Prisma.OpsActionLogUncheckedUpdateInput) => () =>
          tx.opsActionLog.update({ where: { id }, data });
        for (const attempt of [
          change({ reason: "Rewritten" }),
          change({ action: "REFUND_CANCELLED" }),
          change({ surface: "refunds.read" }),
          change({ actorRole: "STAFF" }),
          change({ targetId: randomUUID() }),
          change({ before: { status: "FAILED" } }),
          change({ createdAt: yearsAgo(5) }),
        ]) {
          await refused(tx, attempt, "UPDATE");
        }
        const row0 = await tx.opsActionLog.findUniqueOrThrow({ where: { id } });
        return { reason: row0.reason, after: row0.after };
      }),
    ).toEqual({ reason: "Database tier", after: { status: "SUCCEEDED" } });
  });

  it("keeps the row when its actor's account is deleted, and refuses a swap to another actor", () =>
    inRolledBackTransaction(async (tx) => {
      const actor = await txUser(tx);
      const { id } = await row(tx, { actorUserId: actor });
      await refused(
        tx,
        async () =>
          tx.opsActionLog.update({
            where: { id },
            data: { actorUserId: await txUser(tx) },
          }),
        "UPDATE",
      );
      await tx.user.delete({ where: { id: actor } });
      expect(
        (await tx.opsActionLog.findUniqueOrThrow({ where: { id } }))
          .actorUserId,
      ).toBeNull();
    }));

  it("deletes only a row older than the shortest retention window", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const old = await row(tx, { createdAt: yearsAgo(3) });
        const recent = await row(tx, { createdAt: yearsAgo(1) });
        await tx.opsActionLog.delete({ where: { id: old.id } });
        await refused(
          tx,
          () => tx.opsActionLog.delete({ where: { id: recent.id } }),
          "DELETE",
        );
        return tx.opsActionLog.count({
          where: { id: { in: [old.id, recent.id] } },
        });
      }),
    ).toEqual(1);
  });
});

describe("OrgAuditLog", () => {
  const row = async (tx: Tx, createdAt = new Date()) => {
    const id = randomUUID();
    const org = await tx.organization.create({
      data: { name: `Org ${id.slice(0, 6)}`, slug: `org-${id}` },
    });
    return tx.orgAuditLog.create({
      data: {
        organizationId: org.id,
        category: "SETTINGS",
        action: "SETTINGS_CHANGED",
        description: "Database tier",
        createdAt,
      },
    });
  };

  it("refuses every update", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await row(tx);
        await refused(
          tx,
          () =>
            tx.orgAuditLog.update({
              where: { id },
              data: { description: "x" },
            }),
          "UPDATE",
        );
        return (await tx.orgAuditLog.findUniqueOrThrow({ where: { id } }))
          .description;
      }),
    ).toEqual("Database tier");
  });

  it("deletes a row older than two years, and a recent row only inside a shell organization's delete", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const old = await row(tx, yearsAgo(3));
        const recent = await row(tx);
        await tx.orgAuditLog.delete({ where: { id: old.id } });
        await refused(
          tx,
          () => tx.orgAuditLog.delete({ where: { id: recent.id } }),
          "DELETE",
        );
        await tx.$executeRaw`SELECT set_config('familiarise.org_audit_purge', 'on', true)`;
        await tx.orgAuditLog.delete({ where: { id: recent.id } });
        return tx.orgAuditLog.count({
          where: { id: { in: [old.id, recent.id] } },
        });
      }),
    ).toEqual(0);
  });
});

describe("SupportCaseEvent", () => {
  const event = async (
    tx: Tx,
    data: Partial<Prisma.SupportCaseEventUncheckedCreateInput> = {},
  ) => {
    const supportCase = await txCase(tx);
    return tx.supportCaseEvent.create({
      data: {
        caseId: supportCase.id,
        kind: "STATUS_CHANGED",
        fromValue: "OPEN",
        toValue: "IN_PROGRESS",
        note: "A note",
        ...data,
      },
    });
  };

  it("lets evidence purge clear `note`, and nothing else change", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await event(tx);
        const other = await txCase(tx);
        const change =
          (data: Prisma.SupportCaseEventUncheckedUpdateInput) => () =>
            tx.supportCaseEvent.update({ where: { id }, data });
        for (const attempt of [
          change({ note: "Another note" }),
          change({ kind: "REOPENED" }),
          change({ fromValue: "RESOLVED" }),
          change({ toValue: "CLOSED" }),
          change({ createdAt: yearsAgo(5) }),
          change({ caseId: other.id }),
        ]) {
          await refused(tx, attempt, "UPDATE");
        }
        await tx.supportCaseEvent.update({
          where: { id },
          data: { note: null },
        });
        const row0 = await tx.supportCaseEvent.findUniqueOrThrow({
          where: { id },
        });
        return { note: row0.note, kind: row0.kind };
      }),
    ).toEqual({ note: null, kind: "STATUS_CHANGED" });
  });

  it("keeps the event when its actor's account is deleted", () =>
    inRolledBackTransaction(async (tx) => {
      const actor = await txUser(tx);
      const { id } = await event(tx, { actorId: actor });
      await tx.user.delete({ where: { id: actor } });
      expect(
        (await tx.supportCaseEvent.findUniqueOrThrow({ where: { id } }))
          .actorId,
      ).toBeNull();
    }));

  it("refuses every delete, old rows too", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await event(tx, { createdAt: yearsAgo(9) });
        await refused(
          tx,
          () => tx.supportCaseEvent.delete({ where: { id } }),
          "DELETE",
        );
        return tx.supportCaseEvent.count({ where: { id } });
      }),
    ).toEqual(1);
  });
});

describe("ModerationAction", () => {
  const action = async (
    tx: Tx,
    data: Partial<Prisma.ModerationActionUncheckedCreateInput> = {},
  ) => {
    const report = await tx.moderationReport.create({
      data: {
        type: "PROFILE",
        reason: "Database tier",
        reportedById: await txUser(tx),
        targetUserId: await txUser(tx),
      },
    });
    return tx.moderationAction.create({
      data: {
        actionType: "WARNING_ISSUED",
        reportId: report.id,
        notes: "Staff note",
        sideEffects: { stream: "failed" },
        ...data,
      },
    });
  };

  it("lets the enforcement writers rewrite `sideEffects`, and the scrub clear `notes`", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await action(tx);
        await tx.moderationAction.update({
          where: { id },
          data: { sideEffects: { stream: "ok" } },
        });
        const change =
          (data: Prisma.ModerationActionUncheckedUpdateInput) => () =>
            tx.moderationAction.update({ where: { id }, data });
        for (const attempt of [
          change({ actionType: "USER_BANNED" }),
          change({ notes: "Rewritten note" }),
          change({ createdAt: yearsAgo(5) }),
        ]) {
          await refused(tx, attempt, "UPDATE");
        }
        await tx.moderationAction.update({
          where: { id },
          data: { notes: null },
        });
        const row0 = await tx.moderationAction.findUniqueOrThrow({
          where: { id },
        });
        return { notes: row0.notes, sideEffects: row0.sideEffects };
      }),
    ).toEqual({ notes: null, sideEffects: { stream: "ok" } });
  });

  it("keeps the action when the staff member's account is deleted", () =>
    inRolledBackTransaction(async (tx) => {
      const staff = await txUser(tx);
      const { id } = await action(tx, { takenById: staff });
      await tx.user.delete({ where: { id: staff } });
      expect(
        (await tx.moderationAction.findUniqueOrThrow({ where: { id } }))
          .takenById,
      ).toBeNull();
    }));

  it("refuses every delete", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await action(tx);
        await refused(
          tx,
          () => tx.moderationAction.delete({ where: { id } }),
          "DELETE",
        );
        return tx.moderationAction.count({ where: { id } });
      }),
    ).toEqual(1);
  });
});

describe("TdsRate", () => {
  const rate = (tx: Tx) =>
    tx.tdsRate.create({
      data: {
        lawCode: "IT2025",
        section: `T-${randomUUID().slice(0, 8)}`,
        rateBps: 100,
        effectiveFrom: new Date("2026-04-01T00:00:00Z"),
      },
    });

  it("takes inserts and refuses every update and delete", async () => {
    expect(
      await inRolledBackTransaction(async (tx) => {
        const { id } = await rate(tx);
        await refused(
          tx,
          () => tx.tdsRate.update({ where: { id }, data: { rateBps: 200 } }),
          "UPDATE",
        );
        await refused(tx, () => tx.tdsRate.delete({ where: { id } }), "DELETE");
        return tx.tdsRate.count({ where: { id } });
      }),
    ).toEqual(1);
  });

  it("is seeded insert-if-absent, so a second seed run neither updates nor fails", () =>
    inRolledBackTransaction(async (tx) => {
      await createTdsRates(tx);
      const first = await tx.tdsRate.count();
      await createTdsRates(tx);
      expect(await tx.tdsRate.count()).toBe(first);
    }));
});
