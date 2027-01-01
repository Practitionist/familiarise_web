#!/usr/bin/env python3
"""Turn the mobile repository's schema drift report into a pull-request comment.

Input: the JSON written by the mobile repository's
`scripts/schema/schema_tools.py drift --json`, run with the base branch's
schema as the pinned copy and this branch's schema as the other side.

Output (stdout): a Markdown comment. It lists only the differences that
matter to the mobile backend: breaking ones and warnings, in models and enums
its code uses. The comment starts with a marker so the workflow can find and
update it.

Standard library only; `.github/workflows/mobile-schema-signal.yml` runs it
without installing anything.

Usage: mobile-schema-impact.py <drift.json>
"""

import json
import sys

MARKER = "<!-- mobile-schema-impact -->"

MEANING = {
    "model-removed": "model removed or renamed",
    "field-removed": "column removed or renamed",
    "field-type-changed": "column type changed",
    "field-list-changed": "column changed between a single value and a list",
    "field-now-optional": "required column became optional",
    "field-now-required": "optional column became required",
    "required-field-added": "new required column with no default",
    "relation-removed": "relation field removed or renamed",
    "enum-removed": "enum removed or renamed",
    "enum-value-removed": "enum value removed",
    "enum-value-added": "enum value added",
}


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2

    with open(sys.argv[1], encoding="utf-8") as report:
        differences = json.load(report)["differences"]

    relevant = [
        d for d in differences if d["used"] and d["severity"] in ("breaking", "warning")
    ]
    breaking = [d for d in relevant if d["severity"] == "breaking"]
    warnings = [d for d in relevant if d["severity"] == "warning"]

    lines = [MARKER, "### Mobile impact of this schema change", ""]
    if not relevant:
        lines.append(
            "This change does not remove, rename or retype anything the mobile "
            "backend's code uses."
        )
        print("\n".join(lines))
        return 0

    lines += [
        f"The mobile backend (`Practitionist/familiarise_mobile`) reads this "
        f"database through its own generated client. This pull request changes "
        f"{len(relevant)} thing(s) its code uses: {len(breaking)} breaking, "
        f"{len(warnings)} to check.",
        "",
        "| Severity | What | Where | Detail |",
        "| --- | --- | --- | --- |",
    ]
    for d in breaking + warnings:
        what = MEANING.get(d["kind"], d["kind"])
        detail = d["detail"].replace("|", "\\|") or " "
        lines.append(f"| {d['severity']} | {what} | `{d['subject']}` | {detail} |")
    lines += [
        "",
        "This check never blocks a merge. Breaking means the mobile backend "
        "cannot read or write that model or enum until its schema copy is "
        "synced and its code is updated; an added enum value is breaking "
        "because its decoder rejects a value it does not know. The mobile "
        "repository is notified when this lands on `dev` and opens its sync "
        "pull request.",
    ]
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
