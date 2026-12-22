/**
 * The one form a discount code is stored and looked up in: upper case, with no
 * space around it. Checkout, the code preview and the console all use it, so a
 * code an admin creates is the code a buyer's typing finds.
 */
export function normalizeDiscountCode(raw: string): string {
  return raw.toUpperCase().trim();
}
