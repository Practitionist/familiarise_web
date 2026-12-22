"use client";

import { useState } from "react";

import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

const NOTE_MAX = 10_000;

/** Resolving posts a note the customer reads; the note stays until the resolve succeeds. */
export function ResolveCaseDialog({
  open,
  onOpenChange,
  busy,
  onResolve,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  /** Resolves with the note; a rejection keeps the dialog open with the note. */
  onResolve: (note: string) => Promise<void>;
}>) {
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const ready = note.trim().length > 0 && !busy && !sending;
  const send = async () => {
    setSending(true);
    try {
      await onResolve(note.trim());
      setNote("");
      onOpenChange(false);
    } catch {
      // The mutation has already toasted why; the note waits for a retry.
    } finally {
      setSending(false);
    }
  };
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (sending) return;
        if (!next) setNote("");
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Resolve this case</AlertDialogTitle>
          <AlertDialogDescription>
            The customer reads this note on their case and is told it is
            resolved.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="resolution-note">Resolution note *</Label>
          <Textarea
            id="resolution-note"
            rows={4}
            maxLength={NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="What we did and what happens next"
          />
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>Cancel</AlertDialogCancel>
          <Button disabled={!ready} onClick={() => void send()}>
            Send and resolve
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
