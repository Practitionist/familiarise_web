import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import {
  FILE_STATUS,
  PRODUCT_STATUS,
  TAKEN_DOWN,
} from "@/components/dashboard/backoffice/products/product-labels";
import { ProductDecision } from "@/components/dashboard/backoffice/products/ProductDecision";
import { ProductReviewActions } from "@/components/dashboard/backoffice/products/ProductReviewActions";
import {
  Lines,
  ListRow,
  RecordLayout,
} from "@/components/dashboard/backoffice/record-parts";
import { PageHeader } from "@/components/dashboard/PageScaffold";
import { Panel, PanelRows } from "@/components/dashboard/Panel";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { requireBackofficePage } from "@/lib/auth-guard";
import { can } from "@/lib/backoffice/capability";
import {
  productIdSchema,
  readProductDetail,
  type BackofficeProductFile,
} from "@/lib/backoffice/products-read";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  formatRunningTime,
  isDigitalProductVideo,
} from "@/lib/digital-products/constants";
import { formatFileSize } from "@/lib/documents/document-utils";
import { fileTypeLabel } from "@/lib/documents/file-policy";
import { formatPerson } from "@/lib/backoffice/person";
import { formatReportReference } from "@/lib/moderation/report-reference";
import { OperatorTime } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

export const metadata: Metadata = { title: "Product — Familiarise" };

/** "PDF, 2.1 MB": the type from the file's name, never the raw MIME type. */
const fileFacts = (file: BackofficeProductFile) =>
  `${fileTypeLabel(file)}, ${formatFileSize(file.sizeBytes)}`;

const Nothing = ({ children }: Readonly<{ children: string }>) => (
  <p className="px-4 py-3 text-sm text-muted-foreground sm:px-5">{children}</p>
);

/**
 * One product as a decision page: its open reports with dismiss, takedown and
 * restore, then its files and reviews, with the listing beside them.
 */
export default async function BackofficeProductDetailPage({
  params,
}: Readonly<{ params: Promise<{ tree: string; productId: string }> }>) {
  const { tree, productId } = await params;
  const { cap } = await requireBackofficePage("moderation.manage", tree);
  const id = productIdSchema.safeParse(productId);
  if (!id.success) notFound();
  const product = await readProductDetail(id.data);
  if (!product) notFound();
  const canModerate = can(cap, "moderation.manage");
  const openReports = product.reports.filter((r) => r.resolvedAt === null);
  const closedReports = product.reports.filter((r) => r.resolvedAt !== null);
  // The buyer's download route also serves an operator; a video downloads only when its owner allows it.
  const downloadHref = (file: BackofficeProductFile) =>
    file.status === "VERIFIED" &&
    (!isDigitalProductVideo(file.mimeType) || product.allowVideoDownload)
      ? `/api/digital-products/${encodeURIComponent(product.id)}/assets/${encodeURIComponent(file.id)}/download`
      : null;

  const owner = product.owner ? formatPerson(product.owner) : null;
  return (
    <>
      <PageHeader
        title={product.title}
        breadcrumbs={recordCrumbs(
          "product",
          cap.basePath,
          product.title,
          `${cap.basePath}/moderation?tab=products`,
        )}
        meta={
          <>
            <StatusBadge
              {...(product.takenDownAt
                ? TAKEN_DOWN
                : PRODUCT_STATUS[product.status])}
            />
            <CopyId value={product.id} label="Product ID" />
          </>
        }
      />
      <RecordLayout
        side={
          <Panel title="The listing">
            <Lines
              items={[
                owner
                  ? ["Sold by", owner.primary, owner.secondary]
                  : ["Sold by", product.organizationName ?? "No owner"],
                ["Category", DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]],
                [
                  "Price",
                  product.pricePaise === 0
                    ? "Free"
                    : formatCurrencyAmount(product.pricePaise, "INR"),
                ],
                ["Buyers", String(product.purchases)],
                [
                  "Current files",
                  `${product.fileCount}, ${formatFileSize(product.totalBytes)}`,
                  product.videoSeconds === null
                    ? null
                    : (formatRunningTime(product.videoSeconds) ??
                      "Length unknown"),
                ],
                [
                  "Published",
                  <OperatorTime key="at" value={product.publishedAt} />,
                ],
              ]}
            />
          </Panel>
        }
      >
        <Panel title="Reports and decision">
          <ProductDecision
            product={{
              id: product.id,
              title: product.title,
              takenDownAt: product.takenDownAt?.toISOString() ?? null,
              takedownReason: product.takedownReason,
            }}
            openReports={openReports.map((r) => ({
              id: r.id,
              reason: r.reason,
              createdAt: r.createdAt.toISOString(),
              reporter: r.reporter,
            }))}
            canModerate={canModerate}
            canRestore={can(cap, "users.moderate")}
          />
        </Panel>

        <Panel title="Files" count={product.files.length}>
          {product.files.length === 0 ? (
            <Nothing>No files.</Nothing>
          ) : (
            <PanelRows>
              {product.files.map((f) => {
                const href = downloadHref(f);
                return (
                  <ListRow
                    key={f.id}
                    title={
                      <span className="[overflow-wrap:anywhere]">
                        {f.originalName}
                      </span>
                    }
                    detail={
                      <>
                        <span className="block">
                          {[
                            fileFacts(f),
                            f.durationSeconds
                              ? formatRunningTime(f.durationSeconds)
                              : null,
                            `version ${f.version}`,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                          {", added "}
                          <OperatorTime value={f.createdAt} />
                        </span>
                        {f.rejectReason && (
                          <span className="block">
                            Rejected: {f.rejectReason}
                          </span>
                        )}
                      </>
                    }
                    meta={<StatusBadge {...FILE_STATUS[f.status]} />}
                    actions={
                      href ? (
                        <a
                          href={href}
                          className="inline-flex min-h-10 items-center text-sm font-medium underline underline-offset-4"
                        >
                          Download
                        </a>
                      ) : undefined
                    }
                  />
                );
              })}
            </PanelRows>
          )}
        </Panel>

        <Panel title="Reviews" count={product.reviews.length}>
          {product.reviews.length === 0 ? (
            <Nothing>No reviews yet.</Nothing>
          ) : (
            <PanelRows>
              {product.reviews.map((r) => (
                <li key={r.id} className="space-y-2 px-4 py-3 text-sm sm:px-5">
                  <p className="font-medium">
                    {formatPerson(r.buyer).primary} · {r.rating} out of 5
                    <span className="ml-2 font-normal text-muted-foreground">
                      <OperatorTime value={r.createdAt} />
                      {r.revisionNo > 1 && ", edited"}
                    </span>
                  </p>
                  {r.body && (
                    <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                      {r.body}
                    </p>
                  )}
                  {r.replyBody && (
                    <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                      Seller’s reply: {r.replyBody}
                      {r.replyRemovedAt && " (removed by staff)"}
                    </p>
                  )}
                  {r.reportReason && (
                    <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
                      {r.reportResolvedAt ? "Report, closed" : "Reported"}:{" "}
                      {r.reportReason}
                    </p>
                  )}
                  {r.removedAt && (
                    <p className="text-destructive">
                      Removed{r.removalReason ? `: ${r.removalReason}` : ""}
                    </p>
                  )}
                  {canModerate && (
                    <ProductReviewActions
                      review={{
                        id: r.id,
                        removed: r.removedAt !== null,
                        openReport:
                          r.reportedAt !== null && r.reportResolvedAt === null,
                        liveReply:
                          r.replyBody !== null && r.replyRemovedAt === null,
                      }}
                    />
                  )}
                </li>
              ))}
            </PanelRows>
          )}
        </Panel>

        {closedReports.length > 0 && (
          <Panel title="Resolved reports">
            <PanelRows>
              {closedReports.map((r) => (
                <ListRow
                  key={r.id}
                  title={formatPerson(r.reporter).primary}
                  detail={
                    <>
                      <span className="block whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {r.reason}
                      </span>
                      <span className="block">
                        {formatReportReference(r.id)}, reported{" "}
                        <OperatorTime value={r.createdAt} />, closed{" "}
                        <OperatorTime value={r.resolvedAt} />
                      </span>
                    </>
                  }
                />
              ))}
            </PanelRows>
          </Panel>
        )}
      </RecordLayout>
    </>
  );
}
