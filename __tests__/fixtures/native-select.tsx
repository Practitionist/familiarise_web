/**
 * `@/components/ui/select` as a native `<select>` named by the trigger's
 * `aria-label`, so a jsdom test picks an option with `fireEvent.change`.
 * Use: `vi.mock("<path>/components/ui/select", () => vi.importActual("<path>/__tests__/fixtures/native-select"))`.
 */

import * as React from "react";

type Child = React.ReactElement<Record<string, unknown>>;

export function SelectTrigger(_props: Record<string, unknown>) {
  return null;
}
export function SelectValue() {
  return null;
}
export function SelectContent({
  children,
}: Readonly<{ children?: React.ReactNode }>) {
  return <>{children}</>;
}
export function SelectItem({
  value,
  children,
}: Readonly<{ value: string; children?: React.ReactNode }>) {
  return <option value={value}>{children}</option>;
}

export function Select({
  value,
  onValueChange,
  children,
}: Readonly<{
  value: string;
  onValueChange: (value: string) => void;
  children?: React.ReactNode;
}>) {
  const kids = React.Children.toArray(children).filter((kid): kid is Child =>
    React.isValidElement(kid),
  );
  const trigger = kids.find((kid) => kid.type === SelectTrigger);
  const content = kids.find((kid) => kid.type === SelectContent);
  return (
    <select
      aria-label={String(trigger?.props["aria-label"] ?? "")}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {content?.props.children as React.ReactNode}
    </select>
  );
}
