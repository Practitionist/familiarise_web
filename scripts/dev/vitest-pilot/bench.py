# Times one set of files under several Jest and Vitest set-ups, cold, alternating, on one machine (Linux only).
# Usage: python3 scripts/dev/vitest-pilot/bench.py   (from the repository root)
import contextlib
import os
import shutil
import signal
import subprocess
import tempfile
import time

def paths(name):
    return open(f"scripts/dev/vitest-pilot/{name}.txt").read().split()


def twins(files):
    return [f.replace(".test.", ".vt.test.") for f in files]


FILES = paths("all")
ELIGIBLE = paths("eligible")
CORES = os.cpu_count()
# Jest's own default, which is what the CI jobs run with.
WORKERS = max(CORES - 1, 1)
JEST_CACHE = tempfile.mkdtemp()
VITE_CACHES = ["node_modules/.vite", "node_modules/.vite-temp", "node_modules/.vitest-cache", ".vitest"]
JEST = ["node_modules/.bin/jest", "--coverage=false", f"--maxWorkers={WORKERS}", f"--cacheDirectory={JEST_CACHE}"]
VITEST = ["node_modules/.bin/vitest", "run", f"--maxWorkers={WORKERS}"]
SPLIT = ["-c", "vitest.split.config.mts"]
SHARED = {"ELIGIBLE": "scripts/dev/vitest-pilot/eligible.txt"}
RUNS = {
    "a-jest": ([*JEST, "--runTestsByPath", *FILES], [JEST_CACHE], {}),
    "a-vitest-vmForks": ([*VITEST, *twins(FILES)], VITE_CACHES, {}),
    "b-jest-split": ([*JEST, "-c", "jest.split.config.ts"], [JEST_CACHE], {}),
    "b-vitest-split-vmForks": ([*VITEST, *SPLIT], VITE_CACHES, {}),
    "b-vitest-split-forks": ([*VITEST, *SPLIT], VITE_CACHES, {"POOL": "forks"}),
    "a-vitest-forks": ([*VITEST, "--pool=forks", *twins(FILES)], VITE_CACHES, {}),
    "c-vitest-split-shared-threads": ([*VITEST, *SPLIT], VITE_CACHES, SHARED),
}


def tree(root):
    children = {}
    for pid in os.listdir("/proc"):
        if pid.isdigit():
            try:
                with open(f"/proc/{pid}/stat") as stat:
                    parent = int(stat.read().rsplit(")", 1)[1].split()[1])
            except OSError:
                continue
            children.setdefault(parent, []).append(int(pid))
    found = [root]
    for pid in found:
        found += children.get(pid, [])
    return found


def pss_kb(pid):
    try:
        with open(f"/proc/{pid}/smaps_rollup") as rollup:
            return next((int(line.split()[1]) for line in rollup if line.startswith("Pss:")), 0)
    except OSError:
        return 0


print(f"cores={CORES} workers={WORKERS} files={len(FILES)}", flush=True)
for number in (1, 2, 3):
    for name, (command, caches, extra) in RUNS.items():
        for cache in caches:
            shutil.rmtree(cache, ignore_errors=True)
        with tempfile.TemporaryFile("w+") as log:
            started = time.time()
            process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT, env={**os.environ, "NO_COLOR": "1", **extra})
            peak = 0
            while process.poll() is None:
                peak = max(peak, sum(pss_kb(p) for p in tree(process.pid)))
                if time.time() - started > 300:
                    for pid in reversed(tree(process.pid)):
                        with contextlib.suppress(OSError):
                            os.kill(pid, signal.SIGKILL)
                    process.wait()
                    break
                time.sleep(0.05)
            wall = time.time() - started
            log.seek(0)
            output = log.read()
        summary = [line.strip() for line in output.splitlines() if line.strip().startswith(("Tests", "Test Files", "Test Suites"))]
        print(f"RESULT run={number} {name} wall={wall:.2f}s peak={peak // 1024}MB exit={process.returncode} {summary}", flush=True)
        if process.returncode:
            print(output[-3000:], flush=True)
