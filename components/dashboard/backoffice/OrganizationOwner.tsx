/** An organisation as the owner of a record in a back-office table. */
export function OrganizationOwner({ name }: Readonly<{ name: string | null }>) {
  return (
    <div className="min-w-0" title={name ?? undefined}>
      <p className="truncate font-medium text-foreground">
        {name ?? "Unknown organisation"}
      </p>
      <p className="truncate text-sm text-muted-foreground">Organisation</p>
    </div>
  );
}
