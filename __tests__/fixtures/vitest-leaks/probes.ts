// What one test file could leave behind for the next in a shared worker. `first.probe.ts` and
// `second.probe.ts` both check every item and then dirty it, in one worker, so the second fails on
// whatever `vitest.env.ts` and the pool do not put back.
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import timers from "node:timers";

import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

type Probe = [name: string, isClean: () => boolean, dirty: () => unknown];

const mark = <T extends object>(value: T) => Object.assign(value, { zz: 1 });
const unmarked = (value: unknown) =>
  !Object.hasOwn(Object(value), "zz") && !Object.hasOwn(Object(value), "mock");
const dispatcher = () =>
  Object(Reflect.get(globalThis, Symbol.for("undici.globalDispatcher.1")));

const PROBES: Probe[] = [
  [
    "process.env",
    () => process.env.ZZ_PROBE === undefined,
    () => (process.env.ZZ_PROBE = "x"),
  ],
  [
    "process.env.TZ",
    () => process.env.TZ !== "Asia/Kathmandu",
    () => (process.env.TZ = "Asia/Kathmandu"),
  ],
  [
    "process listeners",
    () => process.listenerCount("zz_probe") === 0,
    () => process.on("zz_probe", () => {}),
  ],
  ["process.exitCode", () => !process.exitCode, () => (process.exitCode = 7)],
  [
    "process.cwd",
    () => process.cwd() !== path.join(import.meta.dirname),
    () => process.chdir(import.meta.dirname),
  ],
  [
    "process property",
    () => !("zzProbe" in process),
    () => Object.assign(process, { zzProbe: 1 }),
  ],
  [
    "process.nextTick",
    () => unmarked(process.nextTick),
    () => {
      const real = process.nextTick;
      process.nextTick = mark((...args: Parameters<typeof real>) =>
        real(...args),
      );
    },
  ],
  ["node:fs", () => unmarked(fs.existsSync), () => vi.spyOn(fs, "existsSync")],
  [
    "node:fs/promises",
    () => unmarked(fsp.readFile),
    () => vi.spyOn(fsp, "readFile"),
  ],
  [
    "node:crypto",
    () => unmarked(crypto.randomUUID),
    () => vi.spyOn(crypto, "randomUUID"),
  ],
  [
    "globalThis.crypto",
    () => unmarked(globalThis.crypto.randomUUID),
    () => vi.spyOn(globalThis.crypto, "randomUUID"),
  ],
  [
    "node:timers",
    () => unmarked(timers.setImmediate),
    () => vi.spyOn(timers, "setImmediate"),
  ],
  ["Date.now", () => unmarked(Date.now), () => vi.spyOn(Date, "now")],
  ["Math.random", () => unmarked(Math.random), () => vi.spyOn(Math, "random")],
  [
    "a global",
    () => !("zzProbe" in globalThis),
    () => Object.assign(globalThis, { zzProbe: 1 }),
  ],
  [
    "globalThis.fetch",
    () => unmarked(globalThis.fetch),
    () => (globalThis.fetch = mark(async () => new Response())),
  ],
  [
    "the fetch dispatcher",
    () => !("zzProbe" in dispatcher()),
    async () => {
      await fetch("data:,");
      Object.assign(dispatcher(), { zzProbe: 1 });
    },
  ],
  [
    "http.globalAgent",
    () => !("zzProbe" in http.globalAgent),
    () => Object.assign(http.globalAgent, { zzProbe: 1 }),
  ],
  [
    "a CommonJS package (pg)",
    () => !("zzProbe" in pg.defaults),
    () => Object.assign(pg.defaults, { zzProbe: 1 }),
  ],
  [
    "an ESM package (zod)",
    () => !("zzProbe" in z.config()),
    () => z.config(Object.assign({}, { zzProbe: 1 })),
  ],
];

export function declareProbes(file: "first" | "second") {
  describe(`${file} file in the worker`, () => {
    // Without a shared worker the second file would pass whatever leaked.
    it("shares its process with the other probe file", () => {
      const record = path.join(String(process.env.VITEST_LEAK_DIR), "pid");
      if (file === "first") fs.writeFileSync(record, String(process.pid));
      else expect(fs.readFileSync(record, "utf8")).toBe(String(process.pid));
    });

    it.each(PROBES)("finds %s as it was", async (_name, isClean, dirty) => {
      expect(isClean()).toBe(true);
      await dirty();
    });
  });
}
