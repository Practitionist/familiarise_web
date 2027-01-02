"use client";

import { useState } from "react";

import {
  SingleTimePicker,
  type SingleTimePickerProps,
  type SingleTimeValue,
} from "@/components/scheduling/SingleTimePicker";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

/** Picks another time for one date of a class that is still being planned. Nothing is saved here. */
export function MovePatternDate({
  from,
  picker,
  onMove,
  onClose,
}: Readonly<{
  /** The date being moved, as the preview prints it. */
  from: string;
  picker: Pick<
    SingleTimePickerProps,
    | "expertId"
    | "sessionMinutes"
    | "zone"
    | "event"
    | "staying"
    | "fullDays"
    | "ownHoursOnly"
    | "allowedStart"
    | "allowedEnd"
  >;
  onMove: (startsAt: string) => void;
  onClose: () => void;
}>) {
  const [to, setTo] = useState<SingleTimeValue | null>(null);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move this date</DialogTitle>
          <DialogDescription>
            {from} moves to the time you pick. Every other date stays.
          </DialogDescription>
        </DialogHeader>
        <DialogBody>
          <SingleTimePicker
            className="w-full"
            {...picker}
            theme="light"
            audience="host"
            purpose="makeup"
            value={to}
            onChange={setTo}
          />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Not now
          </Button>
          <Button
            type="button"
            disabled={to === null}
            onClick={() => to && onMove(to.startsAt)}
          >
            Move this date
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
