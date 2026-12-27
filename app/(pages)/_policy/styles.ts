/** A policy's text. There is no typography plugin, so every element is styled here. */
export const POLICY_TEXT = [
  "mt-8 min-w-0 text-[1.0625rem] leading-[1.7] [&>*]:max-w-[46rem] [&>[data-scroll]]:max-w-none",
  "[&_h2]:mb-4 [&_h2]:mt-12 [&_h2]:scroll-mt-28 [&_h2]:border-t-[1.5px] [&_h2]:border-zinc-300 [&_h2]:pt-8 [&>h2:first-child]:mt-0",
  "[&_h2]:font-headline [&_h2]:text-[clamp(1.5rem,2vw,2rem)] [&_h2]:font-extrabold [&_h2]:leading-[1.15] [&_h2]:tracking-[-0.03em]",
  "[&_h3]:mb-2 [&_h3]:mt-7 [&_h3]:scroll-mt-28 [&_h3]:text-[1.1875rem] [&_h3]:font-bold [&_h3]:leading-snug",
  "[&_p]:my-3.5 [&_li]:marker:text-zinc-500",
  "[&_ul]:my-3.5 [&_ul]:grid [&_ul]:list-disc [&_ul]:gap-2.5 [&_ul]:pl-6",
  "[&_ol]:my-3.5 [&_ol]:grid [&_ol]:list-decimal [&_ol]:gap-2.5 [&_ol]:pl-6",
  "[&_a:not([data-button])]:font-semibold [&_a:not([data-button])]:underline [&_a:not([data-button])]:underline-offset-4 [&_a]:[overflow-wrap:anywhere]",
  "[&_code]:rounded-md [&_code]:bg-zinc-100 [&_code]:px-1.5 [&_code]:py-0.5 [&_code]:text-[0.95em]",
  "[&_table]:w-full [&_table]:min-w-[46rem] [&_table]:border-collapse [&_table]:text-base [&_table]:leading-[1.55]",
  "[&_th]:border-b-2 [&_th]:border-zinc-950 [&_th]:py-3 [&_th]:pr-4 [&_th]:text-left [&_td]:border-b [&_td]:border-zinc-300 [&_td]:py-4 [&_td]:pr-5 [&_td]:align-top",
].join(" ");

/** A boxed aside inside a policy. */
export const POLICY_BOX = "my-6 rounded-2xl bg-zinc-100 px-6 py-5";
export const POLICY_WARNING = `${POLICY_BOX} border-[1.5px] border-rose-300 !bg-rose-50`;
