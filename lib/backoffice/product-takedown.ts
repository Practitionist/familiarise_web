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
