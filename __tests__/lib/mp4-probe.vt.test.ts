/**
 * @vitest-environment node
 */

import { describe, expect, it } from "vitest";
import { MOOV_MAX_BYTES, probeMp4 } from "@/lib/storage/mp4-probe";

import {
  ascii,
  audio,
  audioEntry,
  box,
  concat,
  ftyp,
  fullBox,
  mdat,
  moov,
  idTrak,
  moof,
  mvhd,
  stsz,
  trak,
  u32,
  video,
  visual,
  zeros,
} from "../fixtures/mp4";

/** A reader over the bytes that counts its calls; `size` may exceed the bytes for a sparse file. */
function file(bytes: Uint8Array, size = bytes.length) {
  const reader = {
    reads: 0,
    size,
    read: async (start: number, endInclusive: number) => {
      reader.reads += 1;
      const out = new Uint8Array(endInclusive - start + 1);
      out.set(bytes.subarray(start, Math.min(bytes.length, endInclusive + 1)));
      return out;
    },
  };
  return reader;
}

const probe = (f: ReturnType<typeof file>) =>
  probeMp4({ size: f.size, read: f.read });

/** A track whose `stsd` declares `count` sample descriptions (the entries given by default). */
const describedTrak = (
  handler: string,
  entries: Uint8Array[],
  count = entries.length,
) =>
  box(
    "trak",
    box(
      "mdia",
      box("hdlr", fullBox(0), u32(0), ascii(handler), zeros(12), ascii("x\0")),
      box(
        "minf",
        box("stbl", box("stsd", fullBox(0), u32(count), ...entries), stsz(1)),
      ),
    ),
  );

describe("probeMp4", () => {
  it("accepts H.264 with AAC and reads codec, duration and size", async () => {
    const f = file(concat(ftyp(), moov(video(), audio()), mdat(1024)));
    await expect(probe(f)).resolves.toEqual({
      ok: true,
      videoCodec: "avc1",
      audioCodec: "mp4a",
      durationSeconds: 90,
      width: 1280,
      height: 720,
      fragmented: false,
    });
    expect(f.reads).toBe(1);
  });

  it("accepts avc3 with no audio track", async () => {
    const result = await probe(file(concat(ftyp(), moov(video("avc3")))));
    expect(result).toMatchObject({
      ok: true,
      videoCodec: "avc3",
      audioCodec: null,
    });
  });

  it.each([["hvc1"], ["hev1"], ["av01"], ["vp09"]])(
    "rejects %s video with its codec named",
    async (codec) => {
      const result = await probe(
        file(concat(ftyp(), moov(video(codec), audio()))),
      );
      expect(result).toEqual({
        ok: false,
        reason: "UNSUPPORTED_VIDEO_CODEC",
        codec,
      });
    },
  );

  it.each([
    ["encv", trak("vide", visual("encv"))],
    ["enca", trak("soun", audioEntry("enca"))],
  ])("rejects an encrypted %s sample entry", async (codec, track) => {
    const result = await probe(file(concat(ftyp(), moov(video(), track))));
    expect(result).toEqual({ ok: false, reason: "ENCRYPTED", codec });
  });

  it("rejects audio that is not AAC", async () => {
    const result = await probe(
      file(concat(ftyp(), moov(video(), audio("ac-3")))),
    );
    expect(result).toMatchObject({
      ok: false,
      reason: "UNSUPPORTED_AUDIO_CODEC",
    });
  });

  it("rejects a file with no video track", async () => {
    const result = await probe(file(concat(ftyp(), moov(audio()))));
    expect(result).toEqual({ ok: false, reason: "NO_VIDEO_TRACK" });
  });

  it("finds moov at the end, past a large mdat, in three reads", async () => {
    const f = file(concat(ftyp(), mdat(300_000), moov(video(), audio())));
    await expect(probe(f)).resolves.toMatchObject({ ok: true });
    expect(f.reads).toBe(3);
  });

  it("follows a 64-bit mdat size to the moov after it", async () => {
    const payload = 200_000;
    const large = concat(
      u32(1),
      ascii("mdat"),
      u32(0),
      u32(16 + payload),
      zeros(payload),
    );
    const result = await probe(file(concat(ftyp(), large, moov(video()))));
    expect(result).toMatchObject({ ok: true, videoCodec: "avc1" });
  });

  it("flags a fragmented file and takes its duration from mehd", async () => {
    const fragmented = box(
      "moov",
      mvhd(0, 1000),
      video(),
      box("mvex", box("mehd", fullBox(0), u32(42_000))),
    );
    const result = await probe(file(concat(ftyp(), fragmented, box("moof"))));
    expect(result).toMatchObject({
      ok: true,
      fragmented: true,
      durationSeconds: 42,
    });
  });

  it("rejects a truncated file whose moov runs past the end", async () => {
    const whole = concat(ftyp(), moov(video(), audio()));
    const result = await probe(file(whole.subarray(0, whole.length - 10)));
    expect(result).toEqual({ ok: false, reason: "TRUNCATED" });
  });

  it("treats a zero-size box as running to the end, so a file with no moov is truncated", async () => {
    const f = file(concat(ftyp(), u32(0), ascii("free"), zeros(100)));
    await expect(probe(f)).resolves.toEqual({ ok: false, reason: "TRUNCATED" });
    expect(f.reads).toBe(1);
  });

  it.each([
    ["size 4", concat(u32(4), ascii("free"), zeros(32))],
    [
      "size 1 with a zero 64-bit size",
      concat(u32(1), ascii("free"), u32(0), u32(0), zeros(32)),
    ],
  ])(
    "rejects a box whose %s never advances, without looping",
    async (_label, bad) => {
      const f = file(concat(ftyp(), bad, moov(video())));
      await expect(probe(f)).resolves.toEqual({
        ok: false,
        reason: "TRUNCATED",
      });
      expect(f.reads).toBe(1);
    },
  );

  it("refuses a moov over 32 MiB without reading it", async () => {
    const header = concat(u32(MOOV_MAX_BYTES + 1), ascii("moov"));
    const bytes = concat(ftyp(), header);
    const f = file(bytes, bytes.length - 8 + MOOV_MAX_BYTES + 1);
    await expect(probe(f)).resolves.toEqual({
      ok: false,
      reason: "MOOV_TOO_LARGE",
    });
    expect(f.reads).toBe(1);
  });

  it("stops after eight ranged reads and says the index is out of reach, not that the file is damaged", async () => {
    const skips = Array.from({ length: 10 }, () => box("free", zeros(70_000)));
    const f = file(concat(ftyp(), ...skips, moov(video())));
    await expect(probe(f)).resolves.toEqual({
      ok: false,
      reason: "MOOV_TOO_LARGE",
    });
    expect(f.reads).toBe(8);
  });

  it("refuses an initialisation segment: a video track with no samples and no fragment after it", async () => {
    const init = box(
      "moov",
      mvhd(0, 1000),
      trak("vide", visual("avc1"), 0),
      box("mvex", box("mehd", fullBox(0), u32(0))),
    );
    await expect(probe(file(concat(ftyp(), init)))).resolves.toEqual({
      ok: false,
      reason: "NO_VIDEO_TRACK",
    });
  });

  it("reads past an audio-only fragment to the video one after it", async () => {
    const f = file(
      concat(
        ftyp(),
        fragmentedInit(),
        moof([2, 40]),
        mdat(16),
        moof([1, 30]),
        mdat(16),
      ),
    );
    await expect(probe(f)).resolves.toMatchObject({
      ok: true,
      fragmented: true,
    });
  });

  it("refuses a fragmented file whose fragments carry no video sample", async () => {
    const f = file(
      concat(
        ftyp(),
        fragmentedInit(),
        moof([2, 40]),
        mdat(16),
        moof([1, 0]),
        mdat(16),
      ),
    );
    await expect(probe(f)).resolves.toEqual({
      ok: false,
      reason: "NO_VIDEO_TRACK",
    });
  });

  it("refuses a fast-start file whose last video chunk starts past its end", async () => {
    const head = concat(
      ftyp(),
      box("moov", mvhd(), idTrak(1, "vide", visual("avc1"), 3, [0, 0, 0])),
    );
    const whole = (lastChunkAt: number, mdatBytes: number) =>
      concat(
        ftyp(),
        box(
          "moov",
          mvhd(),
          idTrak(1, "vide", visual("avc1"), 3, [
            head.length + 8,
            head.length + 1_000,
            lastChunkAt,
          ]),
        ),
        mdat(mdatBytes),
      );
    // The intact file: the last chunk starts inside the data.
    const intact = whole(head.length + 2_000, 3_000);
    await expect(probe(file(intact))).resolves.toMatchObject({ ok: true });
    // The same index over data cut short at 1,500 bytes.
    const cut = whole(head.length + 2_000, 3_000).subarray(
      0,
      head.length + 1_500,
    );
    await expect(probe(file(cut))).resolves.toEqual({
      ok: false,
      reason: "TRUNCATED",
    });
  });

  it("refuses a plain MP4 whose video track holds no samples", async () => {
    const empty = moov(trak("vide", visual("avc1"), 0), audio());
    await expect(probe(file(concat(ftyp(), empty)))).resolves.toEqual({
      ok: false,
      reason: "NO_VIDEO_TRACK",
    });
  });

  /** An initialisation segment: video track 1 and audio track 2, both with empty sample tables. */
  const fragmentedInit = () =>
    box(
      "moov",
      mvhd(0, 1000),
      idTrak(1, "vide", visual("avc1"), 0),
      idTrak(2, "soun", audioEntry("mp4a"), 0),
      box("mvex", box("mehd", fullBox(0), u32(42_000))),
    );

  it("accepts a fragmented recording whose video samples are in a fragment after moov, past the first read", async () => {
    const f = file(
      concat(
        ftyp(),
        fragmentedInit(),
        box("free", zeros(70_000)),
        moof([1, 30], [2, 40]),
        mdat(16),
      ),
    );
    await expect(probe(f)).resolves.toMatchObject({
      ok: true,
      fragmented: true,
      durationSeconds: 42,
    });
  });

  it.each([
    [
      "an encrypted second video description",
      describedTrak("vide", [visual("avc1"), visual("encv")]),
      { ok: false, reason: "ENCRYPTED", codec: "encv" },
    ],
    [
      "an HEVC second video description",
      describedTrak("vide", [visual("avc1"), visual("hvc1")]),
      { ok: false, reason: "UNSUPPORTED_VIDEO_CODEC", codec: "hvc1" },
    ],
    [
      "more descriptions declared than the box holds",
      describedTrak("vide", [visual("avc1")], 2),
      { ok: false, reason: "TRUNCATED" },
    ],
  ])("judges every sample description: %s", async (_label, track, verdict) => {
    const result = await probe(file(concat(ftyp(), moov(track, audio()))));
    expect(result).toEqual(verdict);
  });

  it("accepts a track whose descriptions are all H.264", async () => {
    const track = describedTrak("vide", [visual("avc1"), visual("avc3")]);
    const result = await probe(file(concat(ftyp(), moov(track))));
    expect(result).toMatchObject({ ok: true, videoCodec: "avc1", width: 1280 });
  });

  it("refuses a moov of tiny boxes once the box budget is spent, before building them all", async () => {
    const filler = Array.from({ length: 5_000 }, () => box("free"));
    const result = await probe(
      file(concat(ftyp(), moov(video(), audio(), ...filler))),
    );
    expect(result).toEqual({ ok: false, reason: "MOOV_TOO_LARGE" });
  });

  it("keeps ordinary metadata inside the box budget", async () => {
    const extras = Array.from({ length: 200 }, () => box("free", zeros(4)));
    const result = await probe(
      file(concat(ftyp(), moov(video(), audio(), ...extras))),
    );
    expect(result).toMatchObject({ ok: true, videoCodec: "avc1" });
  });

  it.each([
    ["not an ISO file", ascii("this is not a video file at all")],
    ["a QuickTime movie", concat(ftyp("qt  "), moov(video()))],
  ])("rejects %s as not MP4", async (_label, bytes) => {
    await expect(probe(file(bytes))).resolves.toEqual({
      ok: false,
      reason: "NOT_MP4",
    });
  });
});
