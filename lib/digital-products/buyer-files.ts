import "server-only";

import prisma from "@/lib/prisma";
import { lineageDisplayNames } from "@/lib/digital-products/lineage";
import { isDigitalProductVideo } from "@/lib/digital-products/constants";
import type { ProductSectionHeading } from "@/lib/digital-products/sections";

/** A file the buyer can download or play now, under the name buyers always see. */
export interface BuyerFile {
  id: string;
  name: string;
  sizeBytes: number;
  /** A video the buyer plays in the app; null for any other file. */
  video: { durationSeconds: number | null } | null;
  /** False for a video whose expert does not allow downloads. */
  downloadable: boolean;
  /** "new": a file added since purchase, never downloaded; "updated": a newer version since their last download. */
  badge: "new" | "updated" | null;
  /** When the current version replaced an earlier one; null for a first version. */
  updatedAt: Date | null;
  /** The section it is listed under; null for none. */
  sectionId: string | null;
}

/** A file the buyer had that the creator removed. */
export interface RemovedBuyerFile {
  lineageId: string;
  name: string;
  removedAt: Date;
}

export interface BuyerFiles {
  files: BuyerFile[];
  removed: RemovedBuyerFile[];
  /** The product's sections in order; the list shows only those holding a file. */
  sections: ProductSectionHeading[];
}

export interface BuyerAssetRow {
  id: string;
  lineageId: string;
  version: number;
  status: "VERIFIED" | "SUPERSEDED";
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  durationSeconds: number | null;
  order: number;
  sectionId: string | null;
  createdAt: Date;
  verifiedAt: Date | null;
  supersededAt: Date | null;
}

const liveFrom = (row: BuyerAssetRow) => row.verifiedAt ?? row.createdAt;

/**
 * One purchase's view of its product's files. Every version live at or after
 * the purchase is in `rows`; a badge clears once the buyer downloads the
 * lineage after its current version went live.
 */
export function buyerFileView(input: {
  purchasedAt: Date;
  rows: readonly BuyerAssetRow[];
  lastDownloadByLineage: ReadonlyMap<string, Date>;
  nameOf: (row: BuyerAssetRow) => string;
  /** The product lets buyers download its videos as well as play them. */
  allowVideoDownload: boolean;
}): Omit<BuyerFiles, "sections"> {
  const { purchasedAt, lastDownloadByLineage, nameOf } = input;
  const rows = input.rows.filter(
    (r) =>
      r.status === "VERIFIED" ||
      (r.supersededAt !== null && r.supersededAt > purchasedAt),
  );
  const byLineage = new Map<string, BuyerAssetRow[]>();
  for (const row of rows) {
    byLineage.set(row.lineageId, [
      ...(byLineage.get(row.lineageId) ?? []),
      row,
    ]);
  }
  const files = rows
    .filter((r) => r.status === "VERIFIED")
    .sort(
      (a, b) =>
        a.order - b.order || a.createdAt.getTime() - b.createdAt.getTime(),
    )
    .map((current): BuyerFile => {
      const live = liveFrom(current);
      const lastDownload = lastDownloadByLineage.get(current.lineageId);
      const fresh = live > (lastDownload ?? purchasedAt);
      const heldAtPurchase = (byLineage.get(current.lineageId) ?? []).some(
        (r) => liveFrom(r) <= purchasedAt,
      );
      const video = isDigitalProductVideo(current.mimeType);
      return {
        id: current.id,
        name: nameOf(current),
        sizeBytes: current.sizeBytes,
        video: video ? { durationSeconds: current.durationSeconds } : null,
        downloadable: !video || input.allowVideoDownload,
        badge: !fresh
          ? null
          : !heldAtPurchase && !lastDownload
            ? "new"
            : "updated",
        updatedAt: current.version > 1 ? live : null,
        sectionId: current.sectionId,
      };
    });
  const removed: RemovedBuyerFile[] = [];
  for (const [lineageId, versions] of byLineage) {
    if (versions.some((r) => r.status === "VERIFIED")) continue;
    const last = versions.reduce(
      (a, b) =>
        (b.supersededAt?.getTime() ?? 0) > (a.supersededAt?.getTime() ?? 0)
          ? b
          : a,
      versions[0],
    );
    removed.push({
      lineageId,
      name: nameOf(last),
      removedAt: new Date(last.supersededAt?.getTime() ?? 0),
    });
  }
  removed.sort((a, b) => b.removedAt.getTime() - a.removedAt.getTime());
  return { files, removed };
}

/** The file view of each purchase, keyed by purchase id: four reads for any number of purchases (sections ride the product read). */
export async function readBuyerFiles(
  purchases: readonly { id: string; productId: string; createdAt: Date }[],
): Promise<Map<string, BuyerFiles>> {
  const views = new Map<string, BuyerFiles>();
  if (purchases.length === 0) return views;
  const earliest = new Date(
    Math.min(...purchases.map((p) => p.createdAt.getTime())),
  );
  const productIds = [...new Set(purchases.map((p) => p.productId))];
  const [assets, downloads, products] = await Promise.all([
    prisma.digitalProductAsset.findMany({
      where: {
        productId: { in: productIds },
        OR: [
          { status: "VERIFIED" },
          { status: "SUPERSEDED", supersededAt: { gt: earliest } },
        ],
      },
      select: {
        id: true,
        productId: true,
        lineageId: true,
        version: true,
        status: true,
        originalName: true,
        mimeType: true,
        sizeBytes: true,
        durationSeconds: true,
        order: true,
        sectionId: true,
        createdAt: true,
        verifiedAt: true,
        supersededAt: true,
      },
    }),
    prisma.digitalProductDownload.groupBy({
      by: ["purchaseId", "assetId"],
      where: { purchaseId: { in: purchases.map((p) => p.id) } },
      _max: { createdAt: true },
    }),
    prisma.digitalProduct.findMany({
      relationLoadStrategy: "join",
      where: { id: { in: productIds } },
      select: {
        id: true,
        allowVideoDownload: true,
        sections: {
          orderBy: [{ order: "asc" }, { createdAt: "asc" }],
          select: { id: true, title: true },
        },
      },
    }),
  ]);
  const sectionsOf = new Map(products.map((p) => [p.id, p.sections]));
  const allowsDownload = new Set(
    products.filter((p) => p.allowVideoDownload).map((p) => p.id),
  );
  const rows = assets.flatMap((a) =>
    a.status === "VERIFIED" || a.status === "SUPERSEDED"
      ? [{ ...a, status: a.status }]
      : [],
  );
  const nameOf = await lineageDisplayNames(prisma, rows);
  const lineageOf = new Map(rows.map((r) => [r.id, r.lineageId]));
  for (const purchase of purchases) {
    const lastDownloadByLineage = new Map<string, Date>();
    for (const d of downloads) {
      const lineageId = lineageOf.get(d.assetId);
      const at = d._max.createdAt;
      if (d.purchaseId !== purchase.id || !lineageId || !at) continue;
      const seen = lastDownloadByLineage.get(lineageId);
      if (!seen || at > seen) lastDownloadByLineage.set(lineageId, at);
    }
    views.set(purchase.id, {
      ...buyerFileView({
        purchasedAt: purchase.createdAt,
        rows: rows.filter((r) => r.productId === purchase.productId),
        lastDownloadByLineage,
        nameOf,
        allowVideoDownload: allowsDownload.has(purchase.productId),
      }),
      sections: sectionsOf.get(purchase.productId) ?? [],
    });
  }
  return views;
}
