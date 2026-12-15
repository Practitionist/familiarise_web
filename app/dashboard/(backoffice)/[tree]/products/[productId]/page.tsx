import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CopyId } from "@/components/dashboard/backoffice/CopyId";
import { OrganizationOwner } from "@/components/dashboard/backoffice/OrganizationOwner";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  FILE_STATUS,
  PRODUCT_STATUS,
  TAKEN_DOWN,
} from "@/components/dashboard/backoffice/products/product-labels";
import { ProductDecision } from "@/components/dashboard/backoffice/products/ProductDecision";
import { ProductReviewActions } from "@/components/dashboard/backoffice/products/ProductReviewActions";
import {
  DashboardContent,
  PageHeader,
} from "@/components/dashboard/PageScaffold";
import { KeyValueList, Section } from "@/components/dashboard/Section";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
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
import { OperatorTime, OperatorTimeStack } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";
import { recordCrumbs } from "@/lib/dashboard/backoffice-record-crumbs";

export const metadata: Metadata = { title: "Product — Familiarise" };

/** "PDF, 2.1 MB": the type from the file's name, never the raw MIME type. */
const fileFacts = (file: BackofficeProductFile) =>
  `${fileTypeLabel(file)}, ${formatFileSize(file.sizeBytes)}`;

/**
 * One product as a decision page: the listing, its files and its reviews on
 * the left; its open reports with the dismiss, takedown and restore actions on
 * the right.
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
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge
              {...(product.takenDownAt
                ? TAKEN_DOWN
                : PRODUCT_STATUS[product.status])}
            />
            <CopyId value={product.id} label="Product ID" />
          </span>
        }
      />
      <DashboardContent>
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="min-w-0 space-y-6 lg:col-span-2">
            <Section variant="card" title="Listing">
              <KeyValueList
                items={[
                  {
                    label: "Owner",
                    value: product.owner ? (
                      <PersonCell person={product.owner} />
                    ) : (
                      <OrganizationOwner name={product.organizationName} />
                    ),
                  },
                  {
                    label: "Category",
                    value: DIGITAL_PRODUCT_CATEGORY_LABEL[product.category],
                  },
                  {
                    label: "Price",
                    value:
                      product.pricePaise === 0
                        ? "Free"
                        : formatCurrencyAmount(product.pricePaise, "INR"),
                  },
                  { label: "Purchases", value: String(product.purchases) },
                  {
                    label: "Current files",
                    value: `${product.fileCount} · ${formatFileSize(product.totalBytes)}`,
                    hint:
                      product.videoSeconds !== null
                        ? (formatRunningTime(product.videoSeconds) ??
                          "Length unknown")
                        : undefined,
                  },
                  {
                    label: "Published",
                    value: <OperatorTime value={product.publishedAt} />,
                  },
                ]}
              />
            </Section>

            <Section title="Files">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>File</TableHead>
                    <TableHead>Version</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>Reject reason</TableHead>
                    <TableHead>Added</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {product.files.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={6} className="text-muted-foreground">
                        No files.
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {product.files.map((f) => {
                    const href = downloadHref(f);
                    return (
                      <TableRow key={f.id}>
                        <TableCell className="[overflow-wrap:anywhere]">
                          {f.originalName}
                          {href ? (
                            <a
                              href={href}
                              className="block text-xs underline underline-offset-2"
                            >
                              Download
                            </a>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {fileFacts(f)}
                          {f.durationSeconds ? (
                            <div className="text-xs text-muted-foreground">
                              {formatRunningTime(f.durationSeconds)}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell>{f.version}</TableCell>
                        <TableCell>
                          <StatusBadge {...FILE_STATUS[f.status]} />
                        </TableCell>
                        <TableCell>{f.rejectReason ?? "—"}</TableCell>
                        <TableCell>
                          <OperatorTimeStack value={f.createdAt} />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </Section>

            {closedReports.length > 0 ? (
              <Section title="Resolved reports">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Reporter</TableHead>
                      <TableHead>Reason</TableHead>
                      <TableHead>Reported</TableHead>
                      <TableHead>Resolved</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {closedReports.map((r) => (
                      <TableRow key={r.id}>
                        <TableCell>
                          <PersonCell person={r.reporter} />
                        </TableCell>
                        <TableCell className="max-w-96 whitespace-pre-wrap [overflow-wrap:anywhere]">
                          {r.reason}
                        </TableCell>
                        <TableCell>
                          <OperatorTimeStack value={r.createdAt} />
                        </TableCell>
                        <TableCell>
                          <OperatorTimeStack value={r.resolvedAt} />
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </Section>
            ) : null}

            <Section title="Reviews">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Author</TableHead>
                    <TableHead>Rating</TableHead>
                    <TableHead>Review</TableHead>
                    <TableHead>Seller reply</TableHead>
                    <TableHead>Report</TableHead>
                    <TableHead>State</TableHead>
                    {canModerate ? <TableHead>Actions</TableHead> : null}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {product.reviews.length === 0 ? (
                    <TableRow>
                      <TableCell colSpan={7} className="text-muted-foreground">
                        No reviews yet.
                      </TableCell>
                    </TableRow>
                  ) : null}
                  {product.reviews.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell>
                        <PersonCell person={r.buyer} />
                        <OperatorTimeStack value={r.createdAt} />
                      </TableCell>
                      <TableCell>{r.rating} / 5</TableCell>
                      <TableCell className="max-w-96 whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {r.body ?? "—"}
                        {r.revisionNo > 1 ? (
                          <div className="text-xs text-muted-foreground">
                            Edited
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-72 whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {r.replyBody ?? "—"}
                        {r.replyRemovedAt ? (
                          <div className="text-xs text-muted-foreground">
                            Removed by staff
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell className="max-w-72 whitespace-pre-wrap [overflow-wrap:anywhere]">
                        {r.reportReason ?? "—"}
                        {r.reportedAt ? (
                          <div className="text-xs text-muted-foreground">
                            {r.reportResolvedAt ? "Resolved" : "Open"}
                          </div>
                        ) : null}
                      </TableCell>
                      <TableCell>
                        {r.removedAt ? (
                          <>
                            Removed
                            <div className="text-xs text-muted-foreground">
                              {r.removalReason}
                            </div>
                          </>
                        ) : (
                          "Shown"
                        )}
                      </TableCell>
                      {canModerate ? (
                        <TableCell>
                          <ProductReviewActions
                            review={{
                              id: r.id,
                              removed: r.removedAt !== null,
                              openReport:
                                r.reportedAt !== null &&
                                r.reportResolvedAt === null,
                              liveReply:
                                r.replyBody !== null &&
                                r.replyRemovedAt === null,
                            }}
                          />
                        </TableCell>
                      ) : null}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          </div>

          <div className="min-w-0 lg:sticky lg:top-4 lg:self-start">
            <Section variant="card" title="Decision">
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
            </Section>
          </div>
        </div>
      </DashboardContent>
    </>
  );
}
