/** Stands in for lib/compliance/erasure/kept-records where its legs are another suite's subject. */
import { vi } from "vitest";
export const scrubPresenceTx = vi.fn(async () => 0);
export const anonymiseOwnReviewsTx = vi.fn();
export const productsShowingTheirWords = vi.fn(async () => []);
