/**
 * A bounded ISO-BMFF (MP4) box walker: finds `moov` wherever it sits, reads
 * each track's sample entry and says whether the file is H.264 video with AAC
 * or no audio. Pure and runtime-neutral; it runs in the browser over a `File`
 * and on the server over ranged object reads.
 */

/** Reads bytes [start, endInclusive] of the file. */
type ByteRangeReader = (
  start: number,
  endInclusive: number,
) => Promise<Uint8Array>;

export const MP4_PROBE_REASONS = [
  "NOT_MP4",
  "NO_VIDEO_TRACK",
  "UNSUPPORTED_VIDEO_CODEC",
  "UNSUPPORTED_AUDIO_CODEC",
  "ENCRYPTED",
  "MOOV_TOO_LARGE",
  "TRUNCATED",
] as const;
type Mp4ProbeReason = (typeof MP4_PROBE_REASONS)[number];

export type Mp4Probe =
  | {
      ok: true;
      videoCodec: string;
      audioCodec: string | null;
      durationSeconds: number;
      width: number;
      height: number;
      fragmented: boolean;
    }
  | {
      ok: false;
      reason: Mp4ProbeReason;
      /** The sample entry that was refused, such as `hvc1`. */
      codec?: string;
    };

export const MOOV_MAX_BYTES = 32 * 1024 * 1024;
/** The first read covers `ftyp` and, for a fast-start file, `moov` too. */
const HEAD_BYTES = 64 * 1024;
const MAX_READS = 8;
const BOX_HEADER = 8;
const LARGE_BOX_HEADER = 16;
/** Boxes one probe may parse inside `moov`; real recording metadata needs a few dozen. */
const MAX_MOOV_BOXES = 4096;

const VIDEO_CODECS = new Set(["avc1", "avc3"]);
const AUDIO_CODECS = new Set(["mp4a"]);
const ENCRYPTED_ENTRIES = new Set(["encv", "enca"]);
/** Brands of a QuickTime movie rather than an MP4. */
const QUICKTIME_BRAND = "qt  ";

class Truncated extends Error {}
class TooManyBoxes extends Error {}
/** The probe spent its reads before it found what it needs: the layout, not the file, is the problem. */
class OutOfReads extends Error {}

/** The boxes a probe may still parse; spending past zero refuses the file. */
interface BoxBudget {
  left: number;
}

function spend(budget: BoxBudget): void {
  budget.left -= 1;
  if (budget.left < 0) throw new TooManyBoxes();
}

interface Box {
  type: string;
  /** Offset of the box's first header byte. */
  start: number;
  /** Offset of the first payload byte. */
  body: number;
  /** Offset one past the box's last byte. */
  end: number;
}

const fourcc = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(
    bytes[at]!,
    bytes[at + 1]!,
    bytes[at + 2]!,
    bytes[at + 3]!,
  );

const u16 = (bytes: Uint8Array, at: number) =>
  (bytes[at]! << 8) | bytes[at + 1]!;

const u32 = (bytes: Uint8Array, at: number) =>
  ((bytes[at]! << 24) >>> 0) +
  ((bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!);

/** A 64-bit field as a number; past 2^53 it is no real file, so it reads as truncated. */
function u64(bytes: Uint8Array, at: number): number {
  const value = u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);
  if (!Number.isSafeInteger(value)) throw new Truncated();
  return value;
}

/**
 * The box whose header starts at `at` inside `bytes` (absolute offset `base`),
 * within a parent ending at `limit`. Size 1 reads the 64-bit size; size 0 runs
 * to the parent's end; a size smaller than its own header never advances and is truncated.
 */
function readBox(
  bytes: Uint8Array,
  at: number,
  base: number,
  limit: number,
): Box {
  if (at + BOX_HEADER > bytes.length) throw new Truncated();
  const start = base + at;
  const size32 = u32(bytes, at);
  const type = fourcc(bytes, at + 4);
  let header = BOX_HEADER;
  let size: number;
  if (size32 === 1) {
    if (at + LARGE_BOX_HEADER > bytes.length) throw new Truncated();
    header = LARGE_BOX_HEADER;
    size = u64(bytes, at + 8);
  } else if (size32 === 0) {
    size = limit - start;
  } else {
    size = size32;
  }
  if (size < header || start + size > limit) throw new Truncated();
  return { type, start, body: start + header, end: start + size };
}

/** The children of a box whose whole payload is in `bytes` (`base` is its absolute offset). */
function children(
  bytes: Uint8Array,
  base: number,
  from: number,
  to: number,
  budget: BoxBudget,
): Box[] {
  const boxes: Box[] = [];
  let at = from;
  while (at < to) {
    spend(budget);
    const box = readBox(bytes, at - base, base, to);
    boxes.push(box);
    at = box.end;
  }
  return boxes;
}

const child = (boxes: Box[], type: string) =>
  boxes.find((b) => b.type === type);

interface TrackFacts {
  handler: string;
  /** Every sample description's type, in order; samples may select any of them. */
  entries: string[];
  /** Samples the track's own sample table holds; a fragmented file keeps them in `moof` boxes instead. */
  samples: number;
  /** The track id from `tkhd`, which a fragment's `tfhd` names; 0 when absent. */
  trackId: number;
  /** Where the track's last chunk starts in the file (`stco` or `co64`); null without a chunk table. */
  lastChunkOffset: number | null;
  width: number;
  height: number;
}

/** `tkhd`'s track_ID: after FullBox (4), two times of 4 bytes (8 in version 1). */
function trackIdOf(moov: Uint8Array, base: number, trakKids: Box[]): number {
  const tkhd = child(trakKids, "tkhd");
  if (!tkhd) return 0;
  const at = tkhd.body - base;
  const offset = moov[at] === 1 ? 20 : 12;
  if (tkhd.end - tkhd.body < offset + 4) throw new Truncated();
  return u32(moov, at + offset);
}

/** The last entry of `stco` (32-bit offsets) or `co64` (64-bit): FullBox (4), entry_count (4), entries. */
function lastChunkOffsetOf(
  moov: Uint8Array,
  base: number,
  stblKids: Box[],
): number | null {
  const table = child(stblKids, "stco") ?? child(stblKids, "co64");
  if (!table || table.end - table.body < 8) return null;
  const count = u32(moov, table.body - base + 4);
  if (count === 0) return null;
  const width = table.type === "co64" ? 8 : 4;
  const last = table.body + 8 + (count - 1) * width;
  if (last + width > table.end) throw new Truncated();
  return width === 8 ? u64(moov, last - base) : u32(moov, last - base);
}

/** The sample count of `stsz` or `stz2`: FullBox (4), then 4 bytes of size fields, then the count. */
function sampleCount(moov: Uint8Array, base: number, stblKids: Box[]): number {
  const table = child(stblKids, "stsz") ?? child(stblKids, "stz2");
  if (!table) return 0;
  if (table.end - table.body < 12) throw new Truncated();
  return u32(moov, table.body - base + 8);
}

function readTrack(
  moov: Uint8Array,
  base: number,
  trak: Box,
  budget: BoxBudget,
): TrackFacts {
  const trakKids = children(moov, base, trak.body, trak.end, budget);
  const none = {
    entries: [],
    samples: 0,
    trackId: trackIdOf(moov, base, trakKids),
    lastChunkOffset: null,
    width: 0,
    height: 0,
  };
  const mdia = child(trakKids, "mdia");
  if (!mdia) return { handler: "", ...none };
  const mdiaKids = children(moov, base, mdia.body, mdia.end, budget);
  const hdlr = child(mdiaKids, "hdlr");
  // FullBox: version/flags (4), pre_defined (4), handler_type (4).
  if (hdlr && hdlr.end - hdlr.body < 12) throw new Truncated();
  const handler = hdlr ? fourcc(moov, hdlr.body - base + 8) : "";
  const minf = child(mdiaKids, "minf");
  const stbl = minf
    ? child(children(moov, base, minf.body, minf.end, budget), "stbl")
    : undefined;
  const stblKids = stbl
    ? children(moov, base, stbl.body, stbl.end, budget)
    : [];
  const stsd = child(stblKids, "stsd");
  if (!stsd) return { handler, ...none };
  // FullBox (4) then entry_count (4), then that many sample entries.
  if (stsd.end - stsd.body < 8) throw new Truncated();
  const count = u32(moov, stsd.body - base + 4);
  const entries: Box[] = [];
  for (let at = stsd.body + 8; entries.length < count;) {
    spend(budget);
    const entry = readBox(moov, at - base, base, stsd.end);
    entries.push(entry);
    at = entry.end;
  }
  const first = entries[0];
  if (!first) return { handler, ...none };
  // VisualSampleEntry: 8 header, 6 reserved, 2 index, 16 pre-defined, then width and height.
  const visual = first.body - base + 24;
  const sized = handler === "vide" && visual + 4 <= first.end - base;
  return {
    handler,
    entries: entries.map((e) => e.type),
    samples: sampleCount(moov, base, stblKids),
    trackId: none.trackId,
    lastChunkOffset: lastChunkOffsetOf(moov, base, stblKids),
    width: sized ? u16(moov, visual) : 0,
    height: sized ? u16(moov, visual + 2) : 0,
  };
}

/** Movie duration in seconds from `mvhd`, or from `mehd` when a fragmented file leaves `mvhd` at zero. */
function readDuration(
  moov: Uint8Array,
  base: number,
  kids: Box[],
  budget: BoxBudget,
): number {
  const mvhd = child(kids, "mvhd");
  if (!mvhd) return 0;
  const at = mvhd.body - base;
  const version = moov[at];
  const need = version === 1 ? 32 : 20;
  if (mvhd.end - mvhd.body < need) throw new Truncated();
  const timescale = version === 1 ? u32(moov, at + 20) : u32(moov, at + 12);
  let duration = version === 1 ? u64(moov, at + 24) : u32(moov, at + 16);
  const mvex = child(kids, "mvex");
  if (duration === 0 && mvex) {
    const mehd = child(
      children(moov, base, mvex.body, mvex.end, budget),
      "mehd",
    );
    if (mehd) {
      const m = mehd.body - base;
      if (mehd.end - mehd.body < (moov[m] === 1 ? 12 : 8))
        throw new Truncated();
      duration = moov[m] === 1 ? u64(moov, m + 4) : u32(moov, m + 4);
    }
  }
  return timescale > 0 ? duration / timescale : 0;
}

/** The first entry of `tracks` outside `allowed`. */
const firstOutside = (tracks: TrackFacts[], allowed: Set<string>) =>
  tracks.flatMap((t) => t.entries).find((e) => !allowed.has(e));

/** What `moov` says of its video: whether its own tables hold samples, its track ids, where its last chunk starts. */
interface VideoFacts {
  samples: boolean;
  trackIds: number[];
  lastChunkOffset: number | null;
}

/** The verdict on `moov`, and the facts about its video tracks the rest of the file is checked against. */
function judgeMoov(
  moov: Uint8Array,
  box: Box,
): { probe: Mp4Probe; video: VideoFacts } {
  const refuse = (probe: Mp4Probe) => ({
    probe,
    video: { samples: false, trackIds: [], lastChunkOffset: null },
  });
  const base = box.start;
  const budget: BoxBudget = { left: MAX_MOOV_BOXES };
  const kids = children(moov, base, box.body, box.end, budget);
  const tracks = kids
    .filter((b) => b.type === "trak")
    .map((trak) => readTrack(moov, base, trak, budget));
  const encrypted = tracks
    .flatMap((t) => t.entries)
    .find((e) => ENCRYPTED_ENTRIES.has(e));
  if (encrypted) {
    return refuse({ ok: false, reason: "ENCRYPTED", codec: encrypted });
  }
  const video = tracks.filter(
    (t) => t.handler === "vide" && t.entries.length > 0,
  );
  if (video.length === 0)
    return refuse({ ok: false, reason: "NO_VIDEO_TRACK" });
  const badVideo = firstOutside(video, VIDEO_CODECS);
  if (badVideo) {
    return refuse({
      ok: false,
      reason: "UNSUPPORTED_VIDEO_CODEC",
      codec: badVideo,
    });
  }
  const audio = tracks.filter(
    (t) => t.handler === "soun" && t.entries.length > 0,
  );
  const badAudio = firstOutside(audio, AUDIO_CODECS);
  if (badAudio) {
    return refuse({
      ok: false,
      reason: "UNSUPPORTED_AUDIO_CODEC",
      codec: badAudio,
    });
  }
  const first = video[0]!;
  return {
    probe: {
      ok: true,
      videoCodec: first.entries[0]!,
      audioCodec: audio[0]?.entries[0] ?? null,
      durationSeconds: readDuration(moov, base, kids, budget),
      width: first.width,
      height: first.height,
      fragmented: Boolean(child(kids, "mvex")),
    },
    video: {
      samples: video.some((t) => t.samples > 0),
      trackIds: video.map((t) => t.trackId),
      lastChunkOffset: video.reduce<number | null>(
        (last, t) =>
          t.samples > 0 && t.lastChunkOffset !== null
            ? Math.max(last ?? 0, t.lastChunkOffset)
            : last,
        null,
      ),
    },
  };
}

/** Whether a `moof` has a track run of at least one sample for one of `trackIds` (`tfhd` and `trun`: FullBox, then the field). */
function fragmentAddsVideo(
  bytes: Uint8Array,
  moof: Box,
  trackIds: number[],
): boolean {
  const base = moof.start;
  const budget: BoxBudget = { left: MAX_MOOV_BOXES };
  const field = (box: Box | undefined) => {
    if (!box) return 0;
    if (box.end - box.body < 8) throw new Truncated();
    return u32(bytes, box.body - base + 4);
  };
  return children(bytes, base, moof.body, moof.end, budget)
    .filter((b) => b.type === "traf")
    .some((traf) => {
      const kids = children(bytes, base, traf.body, traf.end, budget);
      return (
        trackIds.includes(field(child(kids, "tfhd"))) &&
        kids.some((b) => b.type === "trun" && field(b) > 0)
      );
    });
}

function isMp4Brand(bytes: Uint8Array, ftyp: Box): boolean {
  // major_brand (4), minor_version (4), compatible_brands (4 each).
  if (ftyp.end - ftyp.body < 8) return false;
  const brands = [fourcc(bytes, ftyp.body)];
  for (let at = ftyp.body + 8; at + 4 <= ftyp.end; at += 4) {
    brands.push(fourcc(bytes, at));
  }
  return brands.some((brand) => brand !== QUICKTIME_BRAND);
}

/**
 * Probes an MP4 of `size` bytes in at most eight ranged reads. A recording needs media: samples in a
 * video track's table, or for a fragmented file a `moof` after `moov`; an initialisation segment has none.
 */
export async function probeMp4(opts: {
  size: number;
  read: ByteRangeReader;
}): Promise<Mp4Probe> {
  const { size } = opts;
  let reads = 0;
  const read = async (start: number, endInclusive: number) => {
    if (reads >= MAX_READS) throw new OutOfReads();
    reads += 1;
    const bytes = await opts.read(start, endInclusive);
    if (bytes.length < endInclusive - start + 1) throw new Truncated();
    return bytes;
  };

  try {
    if (size < BOX_HEADER) return { ok: false, reason: "NOT_MP4" };
    const head = await read(0, Math.min(size, HEAD_BYTES) - 1);
    if (fourcc(head, 4) !== "ftyp") return { ok: false, reason: "NOT_MP4" };
    const ftyp = readBox(head, 0, 0, size);
    if (ftyp.end > head.length || !isMp4Brand(head, ftyp)) {
      return { ok: false, reason: "NOT_MP4" };
    }

    /** The top-level box whose header starts at `at`. */
    const boxAt = async (at: number) => {
      const inHead = at + LARGE_BOX_HEADER <= head.length;
      const header = inHead
        ? head.subarray(at, at + LARGE_BOX_HEADER)
        : await read(at, Math.min(size, at + LARGE_BOX_HEADER) - 1);
      return readBox(header, 0, at, size);
    };

    /** The whole of a top-level box, from the head when it lies there. */
    const bodyOf = (box: Box) =>
      box.end <= head.length
        ? head.subarray(box.start, box.end)
        : read(box.start, box.end - 1);

    let at = ftyp.end;
    let judged: { probe: Mp4Probe; trackIds: number[] } | null = null;
    while (at < size) {
      const box = await boxAt(at);
      at = box.end;
      const indexBox = box.type === "moov" || box.type === "moof";
      if (indexBox && box.end - box.start > MOOV_MAX_BYTES) {
        return { ok: false, reason: "MOOV_TOO_LARGE" };
      }
      if (judged) {
        // A fragmented file's media: a fragment that adds samples to a video track; audio-only ones are passed.
        if (
          box.type === "moof" &&
          fragmentAddsVideo(await bodyOf(box), box, judged.trackIds)
        ) {
          return judged.probe;
        }
        continue;
      }
      if (box.type !== "moov") continue;
      const { probe, video } = judgeMoov(await bodyOf(box), box);
      if (!probe.ok) return probe;
      if (video.samples) {
        // The index must point inside the file: a last video chunk at or past its end means the data was cut short.
        if (video.lastChunkOffset !== null && video.lastChunkOffset >= size) {
          return { ok: false, reason: "TRUNCATED" };
        }
        return probe;
      }
      if (!probe.fragmented) return { ok: false, reason: "NO_VIDEO_TRACK" };
      judged = { probe, trackIds: video.trackIds };
    }
    return judged
      ? { ok: false, reason: "NO_VIDEO_TRACK" }
      : { ok: false, reason: "TRUNCATED" };
  } catch (error) {
    if (error instanceof Truncated) return { ok: false, reason: "TRUNCATED" };
    if (error instanceof OutOfReads) {
      return { ok: false, reason: "MOOV_TOO_LARGE" };
    }
    if (error instanceof TooManyBoxes) {
      return { ok: false, reason: "MOOV_TOO_LARGE" };
    }
    throw error;
  }
}
