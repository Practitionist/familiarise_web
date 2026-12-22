# Sorts test files into those that need a DOM and those that do not.
# Usage: python3 scripts/dev/vitest-pilot/classify.py <file-of-paths | -> ; prints "<node|jsdom> <reason> <path>"
import re
import sys

DOM = re.compile(r"@testing-library|\b(window|document|navigator|localStorage|sessionStorage|DOMParser|HTMLElement)\b|<[A-Z][A-Za-z]*[ />]")

for path in (sys.stdin if sys.argv[1] == "-" else open(sys.argv[1])).read().split():
    with open(path) as handle:
        source = handle.read()
    declared = re.search(r"@(?:jest|vitest)-environment\s+(\w+)", source)
    if declared:
        print(declared.group(1), "docblock", path)
    elif path.endswith("x") or DOM.search(source):
        print("jsdom", "uses-dom", path)
    else:
        print("node", "dom-free", path)
