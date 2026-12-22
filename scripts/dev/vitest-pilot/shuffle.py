# Runs the files in several random orders and reports every file whose result is not all-passed.
# Usage: python3 scripts/dev/vitest-pilot/shuffle.py
import json
import os
import subprocess


def twins(name):
    with open(f"scripts/dev/vitest-pilot/{name}.txt") as handle:
        return [f.replace(".test.", ".vt.test.") for f in handle.read().split()]


SPLIT = ["-c", "vitest.split.config.mts"]
RUNS = {
    "vmForks": (twins("all"), {}),
    "split-forks": (SPLIT, {"POOL": "forks"}),
    "split-vmForks": (SPLIT, {}),
}
workers = max(os.cpu_count() - 1, 1)
for name, (arguments, extra) in RUNS.items():
    for seed in (11, 23, 37, 41, 53):
        command = ["node_modules/.bin/vitest", "run", *arguments, f"--maxWorkers={workers}", "--sequence.shuffle.files", f"--sequence.seed={seed}", "--reporter=json", "--outputFile.json=/tmp/shuffle.json"]
        if os.path.exists("/tmp/shuffle.json"):
            os.remove("/tmp/shuffle.json")
        try:
            subprocess.run(command, capture_output=True, timeout=300, env={**os.environ, **extra})
        except subprocess.TimeoutExpired:
            print(f"SHUFFLE {name} seed={seed} TIMEOUT", flush=True)
            continue
        with open("/tmp/shuffle.json") as handle:
            report = json.load(handle)
        bad = [r["name"].split("familiarise_web/")[-1] for r in report["testResults"] if r["status"] != "passed"]
        print(f"SHUFFLE {name} seed={seed} files={len(report['testResults'])} passed={report['numPassedTests']}/{report['numTotalTests']} bad={bad}", flush=True)
