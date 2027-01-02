/** A class with no curriculum can't be saved: the Curriculum section says why, in the schema's own words. */
import { expect, it } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";

import { ContentItemsEditor } from "@/components/offerings/editor/ContentItemsEditor";
import { Form } from "@/components/ui/form";
import { ClassPlanSchema } from "@/schemas/plans";

const schema = ClassPlanSchema.pick({ classContents: true });

function Editor() {
  const form = useForm({
    resolver: zodResolver(schema),
    defaultValues: { classContents: [] },
  });
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(() => undefined)}>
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

it("names what is missing, and the reason goes once a session is added", async () => {
  render(<Editor />);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Publish" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Add at least one session to the curriculum.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Add session" }));
  expect(await screen.findByLabelText("Title")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
});
