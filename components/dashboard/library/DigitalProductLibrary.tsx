import Link from "next/link";
import { FileDown } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ReportProductButton } from "@/components/digital-products/ReportProductButton";
import { BuyerFilesWithReview } from "@/components/digital-products/reviews/BuyerFilesWithReview";
import { RateProductForm } from "@/components/digital-products/reviews/RateProductForm";
import { DIGITAL_PRODUCT_CATEGORY_LABEL } from "@/lib/digital-products/constants";
import type {
  LapsedProductReview,
  LibraryProduct,
} from "@/lib/data/digital-product-library";

/** The buyer's purchased and claimed products, each with its current files, then reviews of products they no longer hold. */
export function DigitalProductLibrary({
  products,
  lapsedReviews,
}: Readonly<{
  products: LibraryProduct[];
  lapsedReviews: LapsedProductReview[];
}>) {
  return (
    <div className="space-y-6">
      <HeldProducts products={products} />
      {lapsedReviews.length > 0 && <LapsedReviews reviews={lapsedReviews} />}
    </div>
  );
}

function HeldProducts({ products }: Readonly<{ products: LibraryProduct[] }>) {
  if (products.length === 0) {
    return (
      <EmptyState
        variant="page"
        icon={FileDown}
        title="Ask the person who’d write the guide"
        description="E-books, templates, videos and other files you buy or claim from experts appear here, ready to download or watch."
        action={
          <Button asChild size="sm">
            <Link href="/explore/products">Browse products</Link>
          </Button>
        }
      />
    );
  }
  return (
    <ul className="space-y-4">
      {products.map((product) => (
        <li key={product.purchaseId}>
          <Card>
            <CardContent className="space-y-3 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <Link
                    href={`/explore/products/${product.slug}`}
                    className="font-medium underline-offset-4 hover:underline"
                  >
                    {product.title}
                  </Link>
                  <p className="text-xs text-muted-foreground">
                    {DIGITAL_PRODUCT_CATEGORY_LABEL[product.category]}
                    {product.creatorName ? ` · by ${product.creatorName}` : ""}
                    {" · "}
                    {product.purchasedAt.toLocaleDateString("en-IN", {
                      dateStyle: "medium",
                    })}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {product.updated && !product.takenDown && (
                    <StatusBadge label="Updated" tone="info" />
                  )}
                  {product.takenDown && (
                    <StatusBadge label="Unavailable" tone="neutral" />
                  )}
                </div>
              </div>
              {product.takenDown && (
                <p className="text-sm text-muted-foreground">
                  {product.free
                    ? "This product was taken down, so its files can no longer be downloaded."
                    : "This product was taken down, so its files can no longer be downloaded. Contact support about a refund."}
                </p>
              )}
              <BuyerFilesWithReview
                productId={product.productId}
                files={
                  product.takenDown
                    ? null
                    : {
                        files: product.files,
                        removed: product.removed,
                        sections: product.sections,
                        free: product.free,
                        refundable: product.refundable,
                      }
                }
                review={{
                  review: product.review,
                  canReview: product.canReview,
                }}
              />
              <ReportProductButton productId={product.productId} />
            </CardContent>
          </Card>
        </li>
      ))}
    </ul>
  );
}

/** The buyer's own reviews of products they no longer hold; the product page may not open for them. */
function LapsedReviews({
  reviews,
}: Readonly<{ reviews: LapsedProductReview[] }>) {
  return (
    <section className="space-y-3" aria-labelledby="lapsed-reviews">
      <div className="space-y-1">
        <h2 id="lapsed-reviews" className="text-sm font-semibold">
          Reviews of products you no longer have
        </h2>
        <p className="text-xs text-muted-foreground">
          After a refund your review stays on the product. You can still change
          or delete it here.
        </p>
      </div>
      <ul className="space-y-3">
        {reviews.map((lapsed) => (
          <li key={lapsed.productId}>
            <Card>
              <CardContent className="space-y-3 p-4">
                <p className="font-medium">{lapsed.title}</p>
                <RateProductForm
                  productId={lapsed.productId}
                  review={lapsed.review}
                  canReview={lapsed.canReview}
                />
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  );
}
