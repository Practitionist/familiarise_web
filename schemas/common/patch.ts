import * as z from "zod";

type WithoutDefault<T extends z.core.SomeType> =
  T extends z.ZodDefault<infer I>
    ? I
    : T extends z.ZodPrefault<infer I>
      ? I
      : T;
type PatchShape<S extends z.ZodRawShape> = {
  [K in keyof S]: z.ZodOptional<WithoutDefault<S[K]>>;
};

/**
 * Every field optional, and an absent field stays absent. Plain `.partial()`
 * fills a defaulted field in, so an edit would overwrite what it left out.
 */
export function patchOf<S extends z.ZodRawShape>(
  schema: z.ZodObject<S>,
): z.ZodObject<PatchShape<S>> {
  const shape = Object.fromEntries(
    Object.entries(schema.shape).map(([key, field]) => {
      if (!(field instanceof z.ZodDefault || field instanceof z.ZodPrefault)) {
        return [key, z.optional(field)];
      }
      if (field.def.checks?.length) {
        throw new Error(`patchOf: put .default() last on "${key}"`);
      }
      return [key, z.optional(field.unwrap())];
    }),
  );
  return z.object(shape as PatchShape<S>);
}
