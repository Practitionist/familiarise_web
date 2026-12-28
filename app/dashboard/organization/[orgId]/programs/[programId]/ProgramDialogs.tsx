"use client";

/** Rename, end and delete: one dialog for each decision. */
import { useState } from "react";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { TextField } from "@/components/dashboard/form/fields";
import { refusalText, sendJson } from "@/lib/dashboard/org-commerce/request";
import { peopleCount } from "../program-words";

interface DialogProps {
  url: string;
  name: string;
  onClose: () => void;
  onDone: () => unknown;
}

/** Sends the change and keeps the dialog open with the server's reason if refused. */
async function send(...args: Parameters<typeof sendJson>) {
  try {
    await sendJson(...args);
  } catch (error) {
    throw new Error(refusalText(error));
  }
}

export function RenameDialog({
  url,
  name,
  onClose,
  onDone,
}: Readonly<DialogProps>) {
  const [next, setNext] = useState(name);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title="Rename program"
      description="Members see the new name straight away."
      confirmLabel="Save"
      onConfirm={async () => {
        if (next.trim().length < 2) {
          throw new Error("Give the program a name of at least 2 letters.");
        }
        await send(url, "PATCH", { name: next.trim() });
        await onDone();
      }}
    >
      <TextField label="Name" value={next} onChange={setNext} />
    </ConfirmDialog>
  );
}

export function EndDialog({
  url,
  name,
  people,
  onClose,
  onDone,
}: Readonly<DialogProps & { people: number }>) {
  const lose = people
    ? `${peopleCount(people)} ${people === 1 ? "loses their place" : "lose their place"} today. `
    : "";
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`End ${name}?`}
      description={`${lose}Sessions already booked still happen, and invoices stay as they are. You can’t start it again.`}
      confirmLabel="End program"
      tone="destructive"
      onConfirm={async () => {
        await send(url, "PATCH", { status: "CANCELLED" });
        await onDone();
      }}
    />
  );
}

export function DeleteDialog({
  url,
  name,
  onClose,
  onDone,
}: Readonly<DialogProps>) {
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={`Delete ${name}?`}
      description="Nobody was ever added to it, so nothing else is affected. The deletion is kept in the activity log."
      confirmLabel="Delete program"
      tone="destructive"
      onConfirm={async () => {
        await send(url, "DELETE");
        await onDone();
      }}
    />
  );
}
