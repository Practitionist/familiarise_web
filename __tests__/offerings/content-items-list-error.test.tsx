/**
 * An empty curriculum blocks saving a class, so the editor says why.
 */
import { expect, it } from "vitest";
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { z } from "zod";

import { ContentItemsEditor } from "@/components/offerings/editor/ContentItemsEditor";
import { Form } from "@/components/ui/form";

const schema = z.object({
  classContents: z
    .array(z.object({ title: z.string() }))
    .min(1, "At least one class content item is required"),
});

function Editor() {
  const form = useForm<z.infer<typeof schema>>({
    resolver: zodResolver(schema),
    defaultValues: { classContents: [] },
  });
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(() => {})}>
        <ContentItemsEditor
          control={form.control}
          name="classContents"
          itemNoun="sessions"
        />
        <button type="submit">Publish</button>
      </form>
    </Form>
  );
}

it("shows the list's own error after a refused save", async () => {
  render(<Editor />);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Publish" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "At least one class content item is required",
  );
});
