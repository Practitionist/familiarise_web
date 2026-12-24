/** A list the reader can tick off; nothing is saved. */
export function CheckList({ items }: Readonly<{ items: string[] }>) {
  return (
    <ul className="grid gap-2.5">
      {items.map((item) => (
        <li key={item}>
          <label className="flex cursor-pointer gap-4 rounded-[14px] bg-white px-5 py-[1.125rem] has-[:checked]:line-through has-[:checked]:opacity-60">
            <input
              type="checkbox"
              className="mt-0.5 h-6 w-6 flex-none accent-page-deep"
            />
            {item}
          </label>
        </li>
      ))}
    </ul>
  );
}
