# Compares a Jest report with a Vitest report of the same suites: every test name must be in both,
# with the same result. Vitest reports the converted file, so `.vt.test` is read as `.test`.
# Usage: python3 scripts/dev/vitest/compare.py <jest.json> <vitest.json>
import collections
import json
import os
import sys


def load(report):
    with open(report) as handle:
        suites = json.load(handle)["testResults"]
    return {
        os.path.relpath(suite["name"]).replace(".vt.test.", ".test."): collections.Counter(
            (" ".join(t["ancestorTitles"] + [t["title"]]), t["status"]) for t in suite["assertionResults"]
        )
        for suite in suites
    }


jest, vitest = load(sys.argv[1]), load(sys.argv[2])
different = sorted(f for f in jest.keys() | vitest.keys() if jest.get(f) != vitest.get(f))
for file in different:
    print(file)
    for name, status in (jest.get(file, collections.Counter()) - vitest.get(file, collections.Counter())):
        print(f"  Jest only:   {status}  {name}")
    for name, status in (vitest.get(file, collections.Counter()) - jest.get(file, collections.Counter())):
        print(f"  Vitest only: {status}  {name}")
count = lambda report: sum(sum(tests.values()) for tests in report.values())
print(f"Jest {len(jest)} files, {count(jest)} tests; Vitest {len(vitest)} files, {count(vitest)} tests; {len(different)} files differ")
sys.exit(1 if different or not jest else 0)
