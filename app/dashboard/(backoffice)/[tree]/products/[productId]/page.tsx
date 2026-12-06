import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { OrganizationOwner } from "@/components/dashboard/backoffice/OrganizationOwner";
import { PersonCell } from "@/components/dashboard/backoffice/PersonCell";
import {
  FILE_STATUS,
  PRODUCT_STATUS,
  TAKEN_DOWN,
} from "@/components/dashboard/backoffice/products/product-labels";
import { TakedownProductButton } from "@/components/dashboard/backoffice/products/TakedownProductButton";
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
} from "@/lib/backoffice/products-read";
import {
  DIGITAL_PRODUCT_CATEGORY_LABEL,
  formatRunningTime,
} from "@/lib/digital-products/constants";
import { formatFileSize } from "@/lib/documents/document-utils";
import { OperatorTime, OperatorTimeStack } from "@/lib/time/operator-time";
import { formatCurrencyAmount } from "@/utils/formatting";

export const metadata: Metadata = { title: "Product — Familiarise" };

/** One product: its facts, file versions, reports and reviews, with the takedown and review doors. */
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
  const canTakeDown = canModerate && product.takenDownAt === null;

  return (
    <>
      <PageHeader
        title={product.title}
        back={{ href: `${cap.basePath}/products`, label: "Products" }}
        meta={
          <StatusBadge
            {...(product.takenDownAt
              ? TAKEN_DOWN
              : PRODUCT_STATUS[product.status])}
          />
        }
        actions={
          canTakeDown ? (
            <TakedownProductButton
              product={{ id: product.id, title: product.title }}
            />
          ) : null
        }
      />
      <DashboardContent>
        <Section variant="card">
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
                label: "Organisation",
                value: product.organizationName ?? "—",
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
              ...(product.takenDownAt
                ? [
                    {
                      label: "Taken down",
                      value: <OperatorTime value={product.takenDownAt} />,
                      hint: product.takedownReason ?? undefined,
                    },
                  ]
                : []),
            ]}
          />
        </Section>

        <Section title="Files" className="mt-6">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Size</TableHead>
                <TableHead>Version</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Reject reason</TableHead>
                <TableHead>Added</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {product.files.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="text-muted-foreground">
                    No files.
                  </TableCell>
                </TableRow>
              ) : null}
              {product.files.map((f) => (
                <TableRow key={f.id}>
                  <TableCell className="[overflow-wrap:anywhere]">
                    {f.originalName}
                  </TableCell>
                  <TableCell>
                    {f.mimeType}
                    {f.durationSeconds ? (
                      <div className="text-xs text-muted-foreground">
                        {formatRunningTime(f.durationSeconds)}
                      </div>
                    ) : null}
                  </TableCell>
                  <TableCell>{formatFileSize(f.sizeBytes)}</TableCell>
                  <TableCell>{f.version}</TableCell>
                  <TableCell>
                    <StatusBadge {...FILE_STATUS[f.status]} />
                  </TableCell>
                  <TableCell>{f.rejectReason ?? "—"}</TableCell>
                  <TableCell>
                    <OperatorTimeStack value={f.createdAt} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>

        <Section title="Reports" className="mt-6">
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
              {product.reports.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={4} className="text-muted-foreground">
                    Nobody has reported this product.
                  </TableCell>
                </TableRow>
              ) : null}
              {product.reports.map((r) => (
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
                    <OperatorTimeStack value={r.resolvedAt} fallback="Open" />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>

        <Section title="Reviews" className="mt-6">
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
                            r.replyBody !== null && r.replyRemovedAt === null,
                        }}
                      />
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      </DashboardContent>
    </>
  );
}
