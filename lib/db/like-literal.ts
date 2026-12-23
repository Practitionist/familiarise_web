/** A filter that matches a stored value whatever its case, taking every character of it literally; use it for addresses. */
export function equalsIgnoringCase(value: string): {
  equals: string;
  mode: "insensitive";
} {
  return {
    equals: value.replace(/[\\%_]/g, String.raw`\$&`),
    mode: "insensitive",
  };
}
