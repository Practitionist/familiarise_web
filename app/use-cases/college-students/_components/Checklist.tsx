import { CHECKLIST } from "../data";

export function Checklist() {
  return (
    <ul className="grid gap-2.5">
      {CHECKLIST.map((item) => (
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
