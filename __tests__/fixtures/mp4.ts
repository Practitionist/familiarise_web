/** Hand-assembled ISO-BMFF boxes for MP4 probe and upload tests; nothing binary is committed. */

export const ascii = (s: string) =>
  new Uint8Array([...s].map((c) => c.charCodeAt(0)));
export const u16 = (n: number) => new Uint8Array([(n >> 8) & 255, n & 255]);
export const u32 = (n: number) =>
  new Uint8Array([
    (n >>> 24) & 255,
    (n >>> 16) & 255,
    (n >>> 8) & 255,
    n & 255,
  ]);
export const zeros = (n: number) => new Uint8Array(n);
export const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
export const box = (type: string, ...payload: Uint8Array[]) => {
  const body = concat(...payload);
  return concat(u32(8 + body.length), ascii(type), body);
};
export const fullBox = (version = 0) => new Uint8Array([version, 0, 0, 0]);

export const ftyp = (brand = "isom") =>
  box("ftyp", ascii(brand), u32(512), ascii(brand), ascii(brand));
export const mvhd = (duration = 90_000, timescale = 1000) =>
  box(
    "mvhd",
    fullBox(0),
    u32(0),
    u32(0),
    u32(timescale),
    u32(duration),
    zeros(80),
  );
export const visual = (type: string) =>
  box(type, zeros(6), u16(1), zeros(16), u16(1280), u16(720), zeros(50));
export const audioEntry = (type: string) =>
  box(type, zeros(6), u16(1), zeros(20));
/** A sample-size table declaring `count` samples of `size` bytes each. */
export const stsz = (count: number, size = 1024) =>
  box("stsz", fullBox(0), u32(size), u32(count));
/** A track whose sample table holds `samples` samples; 0 is an initialisation segment's empty table. */
export const trak = (handler: string, entry: Uint8Array, samples = 1) =>
  box(
    "trak",
    box(
      "mdia",
      box("hdlr", fullBox(0), u32(0), ascii(handler), zeros(12), ascii("x\0")),
      box(
        "minf",
        box("stbl", box("stsd", fullBox(0), u32(1), entry), stsz(samples)),
      ),
    ),
  );
export const video = (type = "avc1") => trak("vide", visual(type));
export const audio = (type = "mp4a") => trak("soun", audioEntry(type));
export const moov = (...children: Uint8Array[]) =>
  box("moov", mvhd(), ...children);
export const mdat = (n: number) => box("mdat", zeros(n));

/** A track header naming `trackId`: FullBox, two times, the id, then the rest of a version-0 `tkhd`. */
export const tkhd = (trackId: number) =>
  box("tkhd", fullBox(0), u32(0), u32(0), u32(trackId), zeros(68));
/** A chunk-offset table: where each chunk of the track starts in the file. */
export const stco = (...offsets: number[]) =>
  box("stco", fullBox(0), u32(offsets.length), ...offsets.map(u32));
/** A track with its id, a sample table of `samples` samples and, when given, its chunk offsets. */
export const idTrak = (
  trackId: number,
  handler: string,
  entry: Uint8Array,
  samples: number,
  offsets: number[] = [],
) =>
  box(
    "trak",
    tkhd(trackId),
    box(
      "mdia",
      box("hdlr", fullBox(0), u32(0), ascii(handler), zeros(12), ascii("x\0")),
      box(
        "minf",
        box(
          "stbl",
          box("stsd", fullBox(0), u32(1), entry),
          stsz(samples),
          ...(offsets.length > 0 ? [stco(...offsets)] : []),
        ),
      ),
    ),
  );
/** A movie fragment whose track runs each name a track id and how many samples it adds. */
export const moof = (...runs: Array<[trackId: number, samples: number]>) =>
  box(
    "moof",
    box("mfhd", fullBox(0), u32(1)),
    ...runs.map(([trackId, samples]) =>
      box(
        "traf",
        box("tfhd", fullBox(0), u32(trackId)),
        box("trun", fullBox(0), u32(samples)),
      ),
    ),
  );
