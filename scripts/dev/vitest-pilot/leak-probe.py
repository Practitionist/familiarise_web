# Writes three identical probe suites per shared object; the second file to run in a worker fails if it leaked.
# Usage: python3 scripts/dev/vitest-pilot/leak-probe.py, from the repository root.
import json
import os
import shutil
import subprocess

# name: (imports, expression that is true on a clean worker, statement that dirties it)
PROBES = {
    "process.env value": ([], "process.env.ZZ_PROBE === undefined", "process.env.ZZ_PROBE = 'x';"),
    "process.env.TZ offset": ([], "new Date(2030, 0, 1).getTimezoneOffset() === 0", "process.env.TZ = 'Asia/Kolkata';"),
    "process listener": ([], "process.listenerCount('zz_probe') === 0", "process.on('zz_probe', () => {});"),
    "process.exitCode": ([], "!process.exitCode", "process.exitCode = 0; process.exitCode = 7;"),
    "process.cwd": ([], "process.cwd() !== '/tmp'", "process.chdir('/tmp');"),
    "process property": ([], "!('zzProbe' in process)", "Object.assign(process, { zzProbe: 1 });"),
    "process.nextTick replaced": ([], "!('zz' in process.nextTick)", "const real = process.nextTick; process.nextTick = Object.assign((...a) => real(...a), { zz: 1 });"),
    "fs patched (default export)": (['import fs from "node:fs";'], "!('zz' in fs.existsSync)", "const real = fs.existsSync; fs.existsSync = Object.assign((p) => real(p), { zz: 1 });"),
    "fs/promises patched": (['import fsp from "node:fs/promises";'], "!('zz' in fsp.readFile)", "const real = fsp.readFile; fsp.readFile = Object.assign((...a) => real(...a), { zz: 1 });"),
    "node:crypto patched": (['import crypto from "node:crypto";'], "!('zz' in crypto.randomUUID)", "const real = crypto.randomUUID; crypto.randomUUID = Object.assign(() => real(), { zz: 1 });"),
    "globalThis.crypto patched": ([], "!('zz' in globalThis.crypto.randomUUID)", "const real = globalThis.crypto.randomUUID.bind(globalThis.crypto); globalThis.crypto.randomUUID = Object.assign(() => real(), { zz: 1 });"),
    "node:timers patched": (['import timers from "node:timers";'], "!('zz' in timers.setImmediate)", "const real = timers.setImmediate; timers.setImmediate = Object.assign((...a) => real(...a), { zz: 1 });"),
    "Date.now spy left on": ([], "!('mock' in Date.now)", "SPY(Date, 'now');"),
    "Math.random spy left on": ([], "!('mock' in Math.random)", "SPY(Math, 'random');"),
    "globalThis property": ([], "!('zzProbe' in globalThis)", "Object.assign(globalThis, { zzProbe: 1 });"),
    "globalThis.fetch replaced": ([], "!('zz' in (globalThis.fetch ?? {}))", "globalThis.fetch = Object.assign(() => Promise.resolve(), { zz: 1 });"),
    "fetch dispatcher (undici)": ([], "!('zzProbe' in (globalThis[Symbol.for('undici.globalDispatcher.1')] ?? {}))", "await fetch('data:,'); Object.assign(globalThis[Symbol.for('undici.globalDispatcher.1')] ?? {}, { zzProbe: 1 });"),
    "http.globalAgent": (['import http from "node:http";'], "!('zzProbe' in http.globalAgent)", "Object.assign(http.globalAgent, { zzProbe: 1 });"),
    "node_modules module state (CJS: lodash)": (['import lodash from "lodash";'], "!('zzProbe' in lodash)", "Object.assign(lodash, { zzProbe: 1 });"),
    "node_modules module state (CJS: pg)": (['import pg from "pg";'], "!('zzProbe' in pg.defaults)", "Object.assign(pg.defaults, { zzProbe: 1 });"),
    "node_modules module state (ESM: zod)": (['import { z } from "zod";'], "z.config().zzProbe === undefined", "z.config({ zzProbe: 1 });"),
}
DIRECTORY = "__tests__/zz_probe"
FAILED = {}

for runner in ("vitest vmForks + reset", "vitest forks", "jest"):
    jest = runner == "jest"
    results = {}
    shutil.rmtree(DIRECTORY, ignore_errors=True)
    os.makedirs(DIRECTORY)
    for index, (name, (imports, clean, dirty)) in enumerate(PROBES.items()):
        spy = "jest.spyOn" if jest else "vi.spyOn"
        for copy in (1, 2, 3):
            lines = [f"/** @{'jest' if jest else 'vitest'}-environment node */", *imports,
                     f'it("p{index:02d}", async () => {{', f"  expect({clean}).toBe(true);",
                     "  " + dirty.replace("SPY", spy), "});", ""]
            suffix = "test.ts" if jest else "vt.test.ts"
            with open(f"{DIRECTORY}/p{index:02d}_{copy}.{suffix}", "w") as handle:
                handle.write("\n".join(lines))
    if jest:
        command = ["node_modules/.bin/jest", "--coverage=false", "--runInBand", "--json", "--outputFile=/tmp/zz-probe.json", "zz_probe"]
    else:
        pool = "forks" if "forks +" not in runner and runner.endswith(" forks") else "vmForks"
        command = ["node_modules/.bin/vitest", "run", f"--pool={pool}", "--maxWorkers=1", "--reporter=json", "--outputFile.json=/tmp/zz-probe.json", "zz_probe"]
    subprocess.run(command, capture_output=True, timeout=400, env={**os.environ, "TZ": "UTC"})
    with open("/tmp/zz-probe.json") as handle:
        report = json.load(handle)
    for suite in report["testResults"]:
        index = int(suite["name"].rsplit("/p", 1)[1][:2])
        statuses = [a["status"] for a in suite["assertionResults"]] or ["load-error"]
        results.setdefault(index, []).extend(statuses)
    FAILED[runner] = results
shutil.rmtree(DIRECTORY, ignore_errors=True)

for index, name in enumerate(PROBES):
    cells = []
    for runner, results in FAILED.items():
        statuses = results.get(index, [])
        cells.append(f"{runner}: " + ("no result" if len(statuses) < 3 else "clean" if statuses.count("passed") == 3 else "LEAKS"))
    print(f"{name} | " + " | ".join(cells))
