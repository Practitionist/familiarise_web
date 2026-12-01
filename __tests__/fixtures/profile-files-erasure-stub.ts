/** Stands in for lib/compliance/erasure/profile-files in erasure suites that pin something else: no row, no storage call. */
export const scrubProfileFilesTx = jest.fn(async () => ({
  "profile-images": [],
  "profile-media": [],
  documents: [],
}));
export const purgeProfileFiles = jest.fn(async () => []);
export const retryProfileFiles = jest.fn(async () => []);
