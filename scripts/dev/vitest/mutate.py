# Breaks one production line per suite and checks that both runners fail on the same tests. The Jest
# original of a converted suite is read back from the base commit for the length of its run.
# Usage: python3 scripts/dev/vitest/mutate.py [base ref, default origin/dev]   (from the repository root)
import json
import os
import subprocess
import sys
import tempfile

S = tempfile.mkdtemp()
BASE = sys.argv[1] if len(sys.argv) > 1 else "origin/dev"
M=[
('lib/feature-flags','lib/feature-flags.ts','ENABLE_HOST_ORGS === "true"','ENABLE_HOST_ORGS !== "true"'),
('stream/bucket-option-reconcile','lib/supabase-storage-core.ts','"bucket missing"}`,\n    );\n    return false;','"bucket missing"}`,\n    );\n    return true;'),
('chat/channel-filter','components/chat/utils/channelUtils.ts','.includes(needle)','.startsWith(needle)'),
('booking-algorithm/initial-allocation-guard','lib/booking/allocation/guards.ts','if (confirmed > 0) {','if (confirmed > 1000) {'),
('booking-algorithm/occurrence-liveness-predicates','lib/booking/allocation/guards.ts','      ...liveOccurrenceWhere,\n      isTentative: false,','      isTentative: false,'),
('booking-algorithm/consultant-request-gate','lib/booking/request-caps.ts','code: "CONSULTANT_PAUSED",','code: "CONSULTANT_AT_CAPACITY",'),
('booking-algorithm/allocate-takes-slot-atoms','lib/booking/allocation/modes/auto.ts','if (consulteeLock) await unlockConsulteeBooking(consulteeLock);','void 0;'),
('maintenance/middleware-unreadable-write','middleware.ts','if (state.unreadable && matchesPrefix(pathname, "/api/cleanup/")) return null;','if (false) return null;'),
('maintenance/phase-convergence','lib/maintenance-keys.ts','MAINTENANCE_CACHE_MS = 15_000','MAINTENANCE_CACHE_MS = 45_000'),
('support/lifecycle-routes','app/api/support/cases/[caseId]/messages/route.ts','{ status: result.replayed ? 200 : 201 },','{ status: 200 },'),
('support/appointment-support-route','app/api/appointments/[appointmentId]/support/route.ts','status: 404,\n        code: "NOT_FOUND",','status: 410,\n        code: "NOT_FOUND",'),
('scheduling/availability-routes-read-only','app/api/scheduling/availability/weekly/route.ts','export async function GET','export async function DELETE() {}\nexport async function GET'),
('digital-products/video-verify','lib/digital-products/verify-asset.ts','reason: formatRejectReason(`VIDEO_${video.reason}`, video.codec),','reason: formatRejectReason(`VIDEO_${video.reason}`),'),
('backoffice/export-csv-button','components/dashboard/backoffice/ExportCsvButton.tsx','saveFile(await response.blob(), filename ?? "export.csv");','saveFile(await response.blob(), "export.csv");'),
('schedule/use-availability-editor','hooks/scheduling/use-availability-editor.ts','snapNotice: gridSnapNotice(typedSlot, snappedSlot),','snapNotice: undefined,'),
('explore/grid-freshness','lib/scheduling/use-availability-window.ts','refetchIntervalInBackground: false,','refetchIntervalInBackground: true,'),
('moderation/report-per-message-dedup','app/api/report/route.ts','organizationId: organizationIdOfChannelData(channel.data),','organizationId: null,'),
]


def run(kind, t):
    ext = ".tsx" if os.path.exists(f"__tests__/{t}.vt.test.tsx") else ".ts"
    out = f"{S}/{kind}.json"
    if os.path.exists(out):
        os.remove(out)
    if kind == "jest":
        path = f"__tests__/{t}.test{ext}"
        original = subprocess.run(["git", "show", f"{BASE}:{path}"], capture_output=True, text=True, check=True).stdout
        with open(path, "x") as handle:
            handle.write(original)
        try:
            subprocess.run(["node_modules/.bin/jest", "--coverage=false", "--json", f"--outputFile={out}", "--runTestsByPath", path], capture_output=True, timeout=300)
        finally:
            os.remove(path)
    else:
        subprocess.run(["node_modules/.bin/vitest", "run", "--reporter=json", f"--outputFile.json={out}", f"__tests__/{t}.vt.test{ext}"], capture_output=True, timeout=300)
    with open(out) as handle:
        data = json.load(handle)
    failed = sorted(
        " ".join(a["ancestorTitles"] + [a["title"]])
        for r in data["testResults"]
        for a in r["assertionResults"]
        if a["status"] == "failed"
    )
    return data["numTotalTests"], failed


bad = 0
for t, path, old, new in M:
    with open(path) as handle:
        source = handle.read()
    if old not in source:
        print("NO MATCH", t, path)
        bad += 1
        continue
    try:
        with open(path, "w") as handle:
            handle.write(source.replace(old, new, 1))
        jest, vitest = run("jest", t), run("vt", t)
    finally:
        with open(path, "w") as handle:
            handle.write(source)
    same = bool(jest[1]) and jest[1] == vitest[1]
    bad += not same
    print(f"{t}: jest {len(jest[1])}/{jest[0]} vitest {len(vitest[1])}/{vitest[0]} {'SAME' if same else 'DIFFERENT OR NOT CAUGHT'}", flush=True)
print(f"{len(M)} mutations, {bad} without a matching failure")
sys.exit(1 if bad else 0)
