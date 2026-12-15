/**
 * @jest-environment node
 */

/**
 * An organisation leaving or entering sale (hosting off, suspended, deactivated,
 * soft-deleted) changes which products the cached marketplace lists, so the
 * organisation purge clears the products data cache as well as its pages.
 */
const mockRevalidatePath = jest.fn();
const mockRevalidateTag = jest.fn();
jest.mock("next/cache", () => ({
  revalidatePath: (...a: unknown[]) => mockRevalidatePath(...a),
  revalidateTag: (...a: unknown[]) => mockRevalidateTag(...a),
}));

import { purgeOrgSurfaces } from "../../lib/data/public-cache";
import { PUBLIC_PRODUCTS_TAG } from "../../lib/digital-products/constants";

it("clears the marketplace products cache along with the organisation's pages", () => {
  purgeOrgSurfaces("acme", "acme-old");

  expect(mockRevalidateTag).toHaveBeenCalledWith(PUBLIC_PRODUCTS_TAG);
  expect(mockRevalidatePath.mock.calls.map((c) => c[0])).toEqual([
    "/explore/enterprise/organisations",
    "/explore/enterprise/organisations/acme",
    "/explore/enterprise/organisations/acme-old",
  ]);
});
