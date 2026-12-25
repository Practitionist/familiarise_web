/** Two columns of things a reader might bring to a call. */
export function BringList({ items }: Readonly<{ items: string[] }>) {
  return (
    <ul className="gap-x-[6vw] md:columns-2 2xl:columns-3">
      {items.map((item) => (
        <li
          key={item}
          className="break-inside-avoid border-b-[1.5px] border-page-line py-[1.125rem] text-xl font-semibold"
        >
          {item}
        </li>
      ))}
    </ul>
  );
}
