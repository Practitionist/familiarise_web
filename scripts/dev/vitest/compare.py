# Compares a Jest report with a Vitest report of the same suites: every test name must be in both,
# with the same result. Vitest reports the converted file, so `.vt.test` is read as `.test`.
# Usage: python3 scripts/dev/vitest/compare.py, in the folder that holds jest-report.json and
# vitest-report.json (the repository root).
import collections
import json
import os
import re
import sys


def tight(text):
    # `[ 1, 2 ]` and `[1, 2]` are the same title.
    return re.sub(r"\[ | \]", lambda space: space.group().strip(), text)


def title(test):
    # Each runner prints an object, a Date or an Error in a title in its own way, so only its place is compared.
    text = " ".join(test["ancestorTitles"] + [test["title"]])
    # Innermost braces first, so that two objects in one title do not swallow the words between them.
    for _ in range(20):
        text = re.sub(r"\{[^{}]*\}", "\0", text)
    text = text.replace("\0", "{...}")
    text = re.sub(r"\n +at [^\n]*:\d+:\d+\)?", "", text)
    text = re.sub(r"\[\w*Error: [^\]]*\](?: \{\.\.\.\})?", "{...}", text).replace(" {...} to ", " to ")
    return re.sub(r"\d{4}-\d\d-\d\dT[\d:.]+Z|\w{3} \w{3} \d\d \d{4} [\d:]+ GMT\+0000 \([^)]*\)", "<date>", text)


def tests(suite):
    pairs = [(title(t), t["status"]) for t in suite["assertionResults"]]
    names = {name for name, _ in pairs}
    # Two titles that differ only in that spacing stay as printed, so losing one of them still shows.
    if len({tight(name) for name in names}) == len(names):
        pairs = [(tight(name), status) for name, status in pairs]
    return collections.Counter(pairs)


def read(handle):
    with handle:
        suites = json.load(handle)["testResults"]
    return {
        os.path.relpath(suite["name"]).replace(".vt.test.", ".test."): tests(suite)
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
