import { NextResponse, type NextRequest } from "next/server";

import { requireBackofficeSurface } from "@/lib/auth-helpers";
import { pageNumberSchema } from "@/lib/backoffice/list-paging";
import type { BackofficeProductsPageInput } from "@/lib/backoffice/product-list-schema";
import {
  PRODUCTS_PAGE_SIZE,
  productFiltersSchema,
  readProducts,
} from "@/lib/backoffice/products-read";
import { reportSentryError } from "@/lib/observability/report";
import { withAmountCurrency } from "@/lib/payments/settlement-currency";

/**
 * GET /api/admin/digital-products: one page of products for Moderation's
 * Products tab. Without `?view` it is the queue of products with an open report,
 * the longest-waiting first.
 */
export async function GET(req: NextRequest) {
  try {
    const auth = await requireBackofficeSurface("moderation.manage");
    if (auth.error) return auth.error;

    const params = new URL(req.url).searchParams;
    const filters = productFiltersSchema.parse({
      q: params.get("q") ?? undefined,
      view: params.get("view") ?? undefined,
      status: params.get("status") ?? undefined,
      category: params.get("category") ?? undefined,
    });
    const page = pageNumberSchema.parse(params.get("page") ?? undefined);
    const { rows, total } = await readProducts({ filters, page });
    const body: BackofficeProductsPageInput = {
      rows,
      total,
      page,
      pageSize: PRODUCTS_PAGE_SIZE,
    };
    return NextResponse.json(withAmountCurrency(body));
  } catch (error) {
    reportSentryError(error, {
      subsystem: "moderation",
      op: "moderation.products",
      expected: false,
    });
    return NextResponse.json(
      { error: "Failed to fetch products" },
      { status: 500 },
    );
  }
}
