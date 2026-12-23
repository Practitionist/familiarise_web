# Compares a Jest report with a Vitest report of the same suites: every test name must be in both,
# with the same result. Vitest reports the converted file, so `.vt.test` is read as `.test`.
# Usage: python3 scripts/dev/vitest/compare.py, in the folder that holds jest-report.json and
# vitest-report.json (the repository root).
import collections
import json
import os
import re
import sys


def title(test):
    # Each runner prints an object or a Date in a title in its own way, so only its place is compared.
    text = " ".join(test["ancestorTitles"] + [test["title"]])
    text = re.sub(r"\{.*\}", "{...}", text, flags=re.S)
    return re.sub(r"\d{4}-\d\d-\d\dT[\d:.]+Z|\w{3} \w{3} \d\d \d{4} [\d:]+ GMT\+0000 \([^)]*\)", "<date>", text)


def read(handle):
    with handle:
        suites = json.load(handle)["testResults"]
    return {
        os.path.relpath(suite["name"]).replace(".vt.test.", ".test."): collections.Counter(
            (title(t), t["status"]) for t in suite["assertionResults"]
        )
        for suite in suites
    }


jest = read(open("jest-report.json"))
vitest = read(open("vitest-report.json"))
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
