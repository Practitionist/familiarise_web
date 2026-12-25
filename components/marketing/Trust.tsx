import { Section } from "./Section";

const PROMISES = [
  {
    title: "Checked first",
    text: "Our team reviews every expert’s profile and documents before it is listed.",
  },
  {
    title: "No surprises",
    text: "You see the total before you pay. We don’t add a booking fee.",
  },
  {
    title: "Your money is protected",
    text: "Cancel a one-to-one call 24 hours ahead and you get a full refund. The same goes if your expert cancels, or once we confirm they didn’t turn up.",
  },
  {
    title: "Reviews you can trust",
    text: "They come only from people who booked and attended.",
  },
];

/** What a buyer of a one-to-one session can count on. */
export function Trust({ flush }: Readonly<{ flush?: boolean }>) {
  return (
    <Section title="You’re in good hands." split flush={flush}>
      <dl className="grid gap-x-10 sm:grid-cols-2">
        {PROMISES.map((promise) => (
          <div
            key={promise.title}
            className="border-t-[1.5px] border-page-line py-6"
          >
            <dt className="text-xl font-bold">{promise.title}</dt>
            <dd className="mt-1.5">{promise.text}</dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}
