/**
 * Stream's public list prices in US dollars per 1,000 minutes; docs/stream/40-platform/05-costs-and-limits.md has the
 * sources. Received video is priced by the pixels of every picture one person receives at once, added together.
 */
interface PictureSize {
  width: number;
  height: number;
}

export const RECEIVED_VIDEO_TIERS = [
  { name: "SD", maxPixels: 308_000, usd: 0.75 },
  { name: "HD", maxPixels: 921_600, usd: 1.5 },
  { name: "Full HD", maxPixels: 2_073_600, usd: 3 },
  { name: "2K", maxPixels: 3_686_400, usd: 6 },
  { name: "4K", maxPixels: 8_847_360, usd: 12 },
] as const;

/** One recording is billed once for each minute of the call, however many people watch. */
export const RECORDING_USD = { "720p": 6, "1080p": 12 } as const;

/** The tier of someone who receives all of these pictures at once. Past the last published tier the last one is used. */
export function receivedVideoUsd(...pictures: PictureSize[]): number {
  const pixels = pictures.reduce((sum, p) => sum + p.width * p.height, 0);
  const tier = RECEIVED_VIDEO_TIERS.find((t) => pixels <= t.maxPixels);
  return (tier ?? RECEIVED_VIDEO_TIERS[RECEIVED_VIDEO_TIERS.length - 1]).usd;
}
