import { useId } from "react";

import { Checkbox } from "@/components/ui/checkbox";

/** The learner's explicit yes to a 1:1 over a class or webinar seat they hold; the server refuses without it. */
export function SeatClashConfirm({
  checked,
  onChange,
}: Readonly<{ checked: boolean; onChange: (checked: boolean) => void }>) {
  const id = useId();
  return (
    <div className="flex items-start gap-2">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onChange(next === true)}
        className="mt-0.5 border-current"
      />
      <label htmlFor={id}>
        Book this session as well. I know the two overlap.
      </label>
    </div>
  );
}
