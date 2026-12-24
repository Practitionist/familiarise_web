// Invariant: the description toolbar writes Markdown into the form value, the
// value the editor saves passes the product route's schema, and the textarea
// keeps the label, description and error wiring that FormControl injects.
import { beforeEach, expect, it, vi } from "vitest";
vi.mock(
  "@/utils/contentValidation",
  async () =>
    await vi.importActual<
      typeof import("../fixtures/content-validation-stub.vt")
    >("../fixtures/content-validation-stub.vt"),
);

import { act, fireEvent, render, screen } from "@testing-library/react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";

import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { MarkdownTextarea } from "@/components/offerings/editor/MarkdownTextarea";
import {
  DIGITAL_PRODUCT_DEFAULTS,
  digitalProductFormSchema,
  type DigitalProductFormValues,
} from "@/components/offerings/editor/adapters";
import { updateDigitalProductSchema } from "@/schemas/digital-products";

const saved = vi.fn<(...args: [DigitalProductFormValues]) => void>();

/** The description field as OfferingFields renders a `markdown` field. */
function Harness({ description }: { description: string }) {
  const form = useForm<DigitalProductFormValues>({
    resolver: zodResolver(digitalProductFormSchema),
    defaultValues: {
      ...DIGITAL_PRODUCT_DEFAULTS,
      title: "Graph workbook",
      description,
    },
  });
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit((values) => saved(values))}>
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <MarkdownTextarea field={field} />
              </FormControl>
              <FormDescription>Select text and press a button.</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <button type="submit">Save</button>
      </form>
    </Form>
  );
}

beforeEach(() => {
  saved.mockClear();
});

it("sends the selection wrapped in bold, and the route's schema accepts it", async () => {
  render(<Harness description={"Learn graphs fast.\n\n- Arrays"} />);
  const textarea = screen.getByLabelText<HTMLTextAreaElement>("Description");
  textarea.setSelectionRange(6, 12);
  fireEvent.click(screen.getByRole("button", { name: "Bold" }));
  expect(textarea.value).toBe("Learn **graphs** fast.\n\n- Arrays");

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(saved).toHaveBeenCalledTimes(1);
  const { description } = saved.mock.calls[0][0];
  expect(description).toBe("Learn **graphs** fast.\n\n- Arrays");
  expect(updateDigitalProductSchema.parse({ description })).toEqual({
    description,
  });
});

it("keeps the label, description and error message attached to the textarea", async () => {
  render(<Harness description="Too short" />);
  const textarea = screen.getByLabelText<HTMLTextAreaElement>("Description");
  expect(textarea.tagName).toBe("TEXTAREA");
  const hint = screen.getByText("Select text and press a button.");
  expect(textarea.getAttribute("aria-describedby")).toBe(hint.id);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
  });
  expect(saved).not.toHaveBeenCalled();
  const error = screen.getByText("At least 10 characters");
  expect(textarea.getAttribute("aria-describedby")?.split(" ")).toEqual([
    hint.id,
    error.id,
  ]);
  expect(textarea.getAttribute("aria-invalid")).toBe("true");
});
