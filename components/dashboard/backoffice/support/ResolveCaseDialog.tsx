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

/** Resolving posts a note the customer reads; the case is not resolved without one. */
export function ResolveCaseDialog({
  open,
  onOpenChange,
  busy,
  onResolve,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy: boolean;
  onResolve: (note: string) => void;
}>) {
  const [note, setNote] = useState("");
  const ready = note.trim().length > 0 && !busy;
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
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
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button
            disabled={!ready}
            onClick={() => {
              onResolve(note.trim());
              setNote("");
            }}
          >
            Send and resolve
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
