"use client";

import { useId, useState } from "react";

import { RecordPicker } from "@/components/dashboard/backoffice/RecordPicker";
import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { Button } from "@/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { BREACH_REPORTING_DEADLINE_HOURS } from "@/lib/backoffice/queue-predicates";
import {
  fromOperatorWallTime,
  toOperatorWallTime,
} from "@/lib/time/operator-zone";

import { postJson } from "./compliance-list";
import { readPastedUserIds, type PastedUserIds } from "./pasted-user-ids";
import { WallTimeField } from "./RecordBreachStep";

interface AffectedPerson {
  id: string;
  title: string;
  detail: string | null;
}

const count = (n: number, one: string, many: string) =>
  `${n.toLocaleString("en-IN")} ${n === 1 ? one : many}`;

/** How many pasted ids are usable, how many repeat a picked person, and which entries are not ids. */
function PastedIdsStatus({
  pasted,
  alreadyPicked,
}: Readonly<{ pasted: PastedUserIds; alreadyPicked: number }>) {
  if (pasted.valid.length === 0 && pasted.invalid.length === 0) return null;
  return (
    <div className="space-y-1 text-xs">
      <p className="text-muted-foreground" aria-live="polite">
        {count(pasted.valid.length, "valid id", "valid ids")}
        {alreadyPicked > 0 &&
          `, ${alreadyPicked} already picked above and counted once`}
        .
      </p>
      {pasted.invalid.length > 0 && (
        <div role="alert" className="text-destructive">
          <p>
            {count(pasted.invalid.length, "entry is", "entries are")} not a user
            id. Fix or remove:
          </p>
          <ul className="list-disc pl-5 font-mono">
            {pasted.invalid.map((entry) => (
              <li key={entry} className="break-all">
                {entry}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Records a breach: who it affected and when the team became aware. People are
 * picked by name or email; a breach that affects many takes their user ids
 * pasted in. Both feed one list, each person once.
 */
export function ReportBreachDialog({
  onReported,
}: Readonly<{ onReported: () => void }>) {
  const [affected, setAffected] = useState<AffectedPerson[]>([]);
  const [pastedText, setPastedText] = useState("");
  const [awareAt, setAwareAt] = useState("");
  const awareId = useId();
  const pasteId = useId();

  const pasted = readPastedUserIds(pastedText);
  const pickedIds = affected.map((person) => person.id);
  const alreadyPicked = pasted.valid.filter((id) =>
    pickedIds.includes(id),
  ).length;
  const affectedUserIds = [...new Set([...pickedIds, ...pasted.valid])];

  const add = (person: AffectedPerson) =>
    setAffected((current) =>
      current.some((p) => p.id === person.id) ? current : [...current, person],
    );
  const remove = (id: string) =>
    setAffected((current) => current.filter((p) => p.id !== id));

  return (
    <ConfirmDialog
      trigger={
        <Button variant="outline" className="min-h-10">
          Report a breach
        </Button>
      }
      title="Report a personal-data breach"
      description={`The detailed report to the Data Protection Board is due ${BREACH_REPORTING_DEADLINE_HOURS} hours after the team became aware, so enter that time, not the time now.`}
      confirmLabel="Record breach"
      tone="destructive"
      requireReason={{ label: "Root cause", minLength: 10 }}
      onConfirm={async ({ reason }) => {
        if (pasted.invalid.length > 0) {
          throw new Error(
            "Fix or remove the pasted entries that are not user ids.",
          );
        }
        if (affectedUserIds.length === 0) {
          throw new Error("Add at least one affected person.");
        }
        const detectedAt = fromOperatorWallTime(awareAt);
        if (!detectedAt) {
          throw new Error("Enter when the team became aware of the breach.");
        }
        await postJson("/api/admin/data-breaches", {
          affectedUserIds,
          rootCause: reason,
          detectedAt: detectedAt.toISOString(),
        });
        setAffected([]);
        setPastedText("");
        setAwareAt("");
        onReported();
      }}
    >
      <div className="space-y-3">
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Affected people</p>
          <RecordPicker
            kind="person"
            label="Affected people"
            placeholder="Search by name or email"
            picked={null}
            onPick={(record) =>
              add({ id: record.id, title: record.title, detail: record.detail })
            }
            onClear={() => undefined}
          />
          {affected.length > 0 && (
            <ul aria-label="Affected people chosen" className="space-y-1">
              {affected.map((person) => (
                <li
                  key={person.id}
                  className="flex items-center justify-between gap-2 text-sm"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-medium">{person.title}</span>
                    {person.detail && (
                      <span className="text-muted-foreground">
                        {" "}
                        · {person.detail}
                      </span>
                    )}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    aria-label={`Remove ${person.title}`}
                    onClick={() => remove(person.id)}
                  >
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <Collapsible>
            <CollapsibleTrigger asChild>
              <Button type="button" variant="ghost" size="sm">
                Paste ids for many people
              </Button>
            </CollapsibleTrigger>
            <CollapsibleContent className="space-y-1.5 pt-1.5">
              <Label htmlFor={pasteId}>User ids</Label>
              <Textarea
                id={pasteId}
                value={pastedText}
                onChange={(event) => setPastedText(event.target.value)}
                rows={4}
                className="font-mono text-sm"
                aria-describedby={`${pasteId}-help`}
              />
              <p
                id={`${pasteId}-help`}
                className="text-xs text-muted-foreground"
              >
                One id per line, or separated by commas.
              </p>
              <PastedIdsStatus pasted={pasted} alreadyPicked={alreadyPicked} />
            </CollapsibleContent>
          </Collapsible>
          {affectedUserIds.length > 0 && (
            <p className="text-sm" aria-live="polite">
              {count(affectedUserIds.length, "person", "people")} will be
              recorded as affected.
            </p>
          )}
        </div>
        <div className="flex items-end gap-2">
          <div className="flex-1">
            <WallTimeField
              id={awareId}
              label="Team became aware (IST)"
              value={awareAt}
              onChange={setAwareAt}
            />
          </div>
          <Button
            type="button"
            variant="outline"
            onClick={() => setAwareAt(toOperatorWallTime(new Date()))}
          >
            Now
          </Button>
        </div>
      </div>
    </ConfirmDialog>
  );
}
