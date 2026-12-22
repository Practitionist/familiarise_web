# Times the pilot files under Jest and Vitest, cold, alternating, on one machine (Linux only).
# Usage: python3 scripts/dev/vitest-pilot/bench.py   (from the repository root)
import os
import shutil
import subprocess
import tempfile
import time

FILES = open("scripts/dev/vitest-pilot/files.txt").read().split()
TWINS = [f.replace(".test.", ".vt.test.") for f in FILES]
CORES = os.cpu_count()
# Jest's own default, which is what the CI jobs run with.
WORKERS = max(CORES - 1, 1)
JEST_CACHE = tempfile.mkdtemp()
VITE_CACHES = ["node_modules/.vite", "node_modules/.vite-temp", "node_modules/.vitest-cache", ".vitest"]
RUNS = {
    "jest": (["node_modules/.bin/jest", "--coverage=false", f"--maxWorkers={WORKERS}", f"--cacheDirectory={JEST_CACHE}", "--runTestsByPath", *FILES], [JEST_CACHE]),
    "vitest": (["node_modules/.bin/vitest", "run", f"--maxWorkers={WORKERS}", *TWINS], VITE_CACHES),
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
    for name, (command, caches) in RUNS.items():
        for cache in caches:
            shutil.rmtree(cache, ignore_errors=True)
        with tempfile.TemporaryFile("w+") as log:
            started = time.time()
            process = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
            peak = 0
            while process.poll() is None:
                peak = max(peak, sum(pss_kb(p) for p in tree(process.pid)))
                time.sleep(0.05)
            wall = time.time() - started
            log.seek(0)
            output = log.read()
        summary = [line.strip() for line in output.splitlines() if line.strip().startswith(("Tests", "Test Files", "Test Suites"))]
        print(f"RESULT run={number} {name} wall={wall:.2f}s peak={peak // 1024}MB exit={process.returncode} {summary}", flush=True)
        if process.returncode:
            print(output[-3000:], flush=True)
