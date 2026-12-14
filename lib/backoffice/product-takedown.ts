/** The takedown door's request: the product in the path, the operator's reason in the body. */
export function productTakedownRequest(
  productId: string,
  reason: string,
): { url: string; body: { reason: string } } {
  return {
    url: `/api/admin/digital-products/${encodeURIComponent(productId)}/takedown`,
    body: { reason: reason.trim() },
  };
}

/** The dismiss door's request: one open report of the product, closed without touching the product. */
export function productReportDismissRequest(
  productId: string,
  reportId: string,
  reason: string,
): { url: string; body: { reason: string } } {
  return {
    url: `/api/admin/digital-products/${encodeURIComponent(productId)}/reports/${encodeURIComponent(reportId)}/dismiss`,
    body: { reason: reason.trim() },
  };
}

/** The restore door's request: lifts the product's takedown. */
export function productRestoreRequest(
  productId: string,
  reason: string,
): { url: string; body: { reason: string } } {
  return {
    url: `/api/admin/digital-products/${encodeURIComponent(productId)}/restore`,
    body: { reason: reason.trim() },
  };
}
