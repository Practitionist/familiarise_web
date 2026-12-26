/** `path` with a page's `searchParams` appended, repeated keys kept. */
export function withQuery(
  path: string,
  searchParams: Record<string, string | string[] | undefined>,
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(searchParams)) {
    for (const item of [value].flat()) {
      if (item !== undefined) query.append(key, item);
    }
  }
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}
