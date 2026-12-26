"use client";

/** Settings › Profile: how the organisation is shown, its pictures, and what it does here. */
import Image from "next/image";
import Link from "next/link";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import {
  SelectField,
  TextArea,
  TextField,
  TwoFields,
} from "@/components/dashboard/form/fields";
import { Blocked, More, Note } from "@/components/dashboard/form/parts";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { SettingsSaveBar } from "@/components/dashboard/SettingsLayout";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { ImageUploadStatus } from "@/components/uploads/ImageUploadStatus";
import { useToast } from "@/hooks/use-toast";
import {
  fetchOrgDetails,
  orgDetailsQueryKey,
} from "@/lib/api/organizations/org-details";
import {
  orgApi,
  RefusalError,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import {
  ORG_DIRECTORY_TYPE_CHOICES,
  ORG_DIRECTORY_TYPE_LABEL,
  ORG_SIZE_BUCKET_LABEL,
} from "@/lib/labels/org-labels";
import {
  uploadImage,
  type ImageUploadProgress,
} from "@/lib/storage/image-upload-client";
import { imageAcceptAttr } from "@/lib/storage/image-upload-policy";
import { counted } from "../billing/billing-words";
import { useOrgRole } from "../useOrgRole";
import { FormProblem, SwitchRow, useKeptForm, WithSettings } from "./parts";
import { settingsKey, useSaveSettings, type OrgSettings } from "./settings-api";

/** The select needs a value of its own for "nothing stored". */
const NOT_SET = "none";

const formOf = ({ organization, profile }: OrgSettings) => ({
  name: organization.name,
  slug: organization.slug,
  description: profile.description ?? "",
  directoryType: profile.directoryType ?? NOT_SET,
  sizeBucket: profile.sizeBucket ?? NOT_SET,
  industry: profile.industry ?? "",
  website: profile.website ?? "",
  supportContactEmail: profile.supportContactEmail ?? "",
  escalationContactEmail: profile.escalationContactEmail ?? "",
});
type Form = ReturnType<typeof formOf>;

/** Only what was changed; an empty box clears what was stored. */
export function changedProfile(form: Form, was: Form): Record<string, unknown> {
  const keys = Object.keys(form) as (keyof Form)[];
  return Object.fromEntries(
    keys
      .filter((k) => form[k].trim() !== was[k])
      .map((k) => {
        const typed = form[k].trim();
        return [k, typed === "" || typed === NOT_SET ? null : typed];
      }),
  );
}

function ProfileForm({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can } = useOrgRole(orgId);
  const { toast } = useToast();
  const saved = formOf(data);
  const { version } = data.profile;
  const { form, set, reset } = useKeptForm(saved, version);
  const [problem, setProblem] = useState<string | null>(null);
  const save = useSaveSettings(orgId, version);
  const changed = changedProfile(form, saved);
  const dirty = Object.keys(changed).length > 0;

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (form.name.trim().length < 2) {
          setProblem("Enter the organisation’s name.");
          return;
        }
        if (form.slug.trim().length < 2) {
          setProblem("Enter a web address of at least two letters.");
          return;
        }
        setProblem(null);
        save.mutate(changed, {
          onSuccess: () => toast({ title: "Saved" }),
          onError: (error) => setProblem(refusalText(error)),
        });
      }}
    >
      <Panel title="Profile" padded>
        <div className="space-y-4">
          <TwoFields>
            <TextField
              label="Name"
              value={form.name}
              onChange={set("name")}
              maxLength={200}
            />
            <TextField
              label="Web address"
              value={form.slug}
              onChange={(v) =>
                set("slug")(v.toLowerCase().replaceAll(/[^a-z0-9-]/g, "-"))
              }
              disabled={!can("settings.ownerFields")}
              hint={
                can("settings.ownerFields")
                  ? "Changing it breaks old links."
                  : "Only an owner can change it."
              }
              maxLength={80}
            />
          </TwoFields>
          <TextArea
            label="About"
            value={form.description}
            onChange={set("description")}
            maxLength={5000}
          />
          <TwoFields>
            <SelectField
              label="Type of place"
              value={form.directoryType}
              onChange={set("directoryType")}
              options={[
                { value: NOT_SET, label: "Not set" },
                ...ORG_DIRECTORY_TYPE_CHOICES.map((value) => ({
                  value: value as string,
                  label: ORG_DIRECTORY_TYPE_LABEL[value],
                })),
              ]}
            />
            <SelectField
              label="Size"
              value={form.sizeBucket}
              onChange={set("sizeBucket")}
              options={[
                { value: NOT_SET, label: "Not set" },
                ...Object.entries(ORG_SIZE_BUCKET_LABEL).map(
                  ([value, label]) => ({ value, label }),
                ),
              ]}
            />
          </TwoFields>
          <TwoFields>
            <TextField
              label="Industry"
              value={form.industry}
              onChange={set("industry")}
              maxLength={120}
            />
            <TextField
              label="Website"
              type="url"
              value={form.website}
              onChange={set("website")}
              placeholder="https://"
            />
          </TwoFields>
          <TwoFields>
            <TextField
              label="Who members can write to"
              type="email"
              value={form.supportContactEmail}
              onChange={set("supportContactEmail")}
            />
            <TextField
              label="Who we tell when a reply is late"
              optional
              type="email"
              value={form.escalationContactEmail}
              onChange={set("escalationContactEmail")}
              hint="We write here when a support case about you passes its reply time."
            />
          </TwoFields>
        </div>
      </Panel>
      <FormProblem text={problem} />
      <SettingsSaveBar
        guardLeave
        isDirty={dirty}
        isSaving={save.isPending}
        onReset={() => {
          setProblem(null);
          reset();
        }}
      />
    </form>
  );
}

const PICTURES = {
  logo: {
    title: "Logo",
    target: "ORG_LOGO",
    detail: "Square, up to 2 MB. On your page and your invoices.",
  },
  banner: {
    title: "Banner",
    target: "ORG_BANNER",
    detail: "Wide, up to 5 MB. Across the top of your page.",
  },
} as const;

function Picture({
  orgId,
  asset,
  url,
  initial,
}: Readonly<{
  orgId: string;
  asset: keyof typeof PICTURES;
  url: string | null;
  initial: string;
}>) {
  const { title, target, detail } = PICTURES[asset];
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<ImageUploadProgress | null>(null);
  const [removing, setRemoving] = useState(false);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: orgDetailsQueryKey(orgId) });

  const upload = async (file: File) => {
    setBusy(true);
    try {
      await uploadImage({ target, orgId }, file, setProgress);
      setProgress(null);
      await refresh();
      toast({ title: `${title} changed` });
    } catch {
      // The status under the row says why.
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  };

  return (
    <>
      <PanelRow
        leading={
          asset === "logo" ? (
            <Avatar className="h-9 w-9">
              {url && <AvatarImage src={url} alt="" />}
              <AvatarFallback className="text-xs">{initial}</AvatarFallback>
            </Avatar>
          ) : url ? (
            // `unoptimized`: an uploaded picture on a host the optimiser is not set up for.
            <Image
              src={url}
              alt=""
              width={96}
              height={36}
              unoptimized
              className="h-9 w-24 rounded-md border border-border object-cover"
            />
          ) : undefined
        }
        title={title}
        detail={
          <>
            {detail}
            <ImageUploadStatus progress={progress} />
          </>
        }
        actions={
          <>
            <input
              ref={input}
              type="file"
              accept={imageAcceptAttr(target)}
              className="hidden"
              aria-label={`Choose a ${title.toLowerCase()}`}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void upload(file);
              }}
            />
            <Button
              variant="outline"
              className="min-h-10"
              disabled={busy}
              aria-label={`${url ? "Change" : "Add one"}: ${title.toLowerCase()}`}
              onClick={() => input.current?.click()}
            >
              {busy ? "Uploading…" : url ? "Change" : "Add one"}
            </Button>
            {url && (
              <More
                label={`More for the ${title.toLowerCase()}`}
                items={[
                  {
                    label: "Remove it",
                    destructive: true,
                    onSelect: () => setRemoving(true),
                  },
                ]}
              />
            )}
          </>
        }
      />
      <ConfirmDialog
        open={removing}
        onOpenChange={setRemoving}
        title={`Remove the ${title.toLowerCase()}?`}
        description="It goes from the dashboard, your invoices and your page. You can add another one."
        confirmLabel="Remove"
        tone="destructive"
        onConfirm={async () => {
          try {
            await sendJson(orgApi(orgId, `branding/${asset}`), "DELETE");
          } catch (error) {
            throw new Error(refusalText(error));
          }
          await refresh();
        }}
      />
    </>
  );
}

const windDown = z.object({
  counts: z
    .partialRecord(
      z.enum([
        "outstandingInvoices",
        "liveAssignments",
        "experts",
        "pendingPayouts",
        "unsettledEarnings",
      ]),
      z.number(),
    )
    .catch({}),
});

/** What still has to finish before the organisation can stop paying, or stop hosting. */
function openItems(error: unknown, base: string) {
  if (!(error instanceof RefusalError)) return [];
  const parsed = windDown.safeParse(error.body);
  const counts = parsed.success ? parsed.data.counts : {};
  const items = [
    {
      n: counts.outstandingInvoices,
      noun: ["invoice isn’t paid", "invoices aren’t paid"],
      detail: "Pay what is owed first.",
      path: "billing?tab=invoices",
      link: "Billing",
    },
    {
      n: counts.liveAssignments,
      noun: ["person is on a program", "people are on programs"],
      detail: "End the programs, or wait until their periods finish.",
      path: "programs",
      link: "Programs",
    },
    {
      n: counts.experts,
      noun: ["expert is still here", "experts are still here"],
      detail: "Remove them first. They keep their own sessions and pay.",
      path: "members",
      link: "Members",
    },
    {
      n: counts.pendingPayouts,
      noun: ["payout is on its way", "payouts are on their way"],
      detail: "Wait for it to reach your bank.",
      path: "payouts",
      link: "Payouts",
    },
    {
      n: counts.unsettledEarnings,
      noun: ["session isn’t paid out", "sessions aren’t paid out"],
      detail: "They’re paid out on your next payout.",
      path: "payouts",
      link: "Payouts",
    },
  ];
  return items.flatMap(({ n, noun, detail, path, link }) =>
    n
      ? [
          {
            title: counted(n, noun[0], noun[1]),
            detail,
            href: `${base}/${path}`,
            link,
          },
        ]
      : [],
  );
}

const TURN_OFF = {
  canSponsor: {
    title: "Stop paying for members’ sessions?",
    description:
      "Members can’t book on the organisation any more, and Programs, Contracts and Billing leave the menu. Sessions already booked still happen.",
  },
  canHost: {
    title: "Stop hosting experts?",
    description:
      "Experts can’t give sessions through the organisation any more, and Offerings and Payouts leave the menu.",
  },
} as const;
type Capability = keyof typeof TURN_OFF;

function WhatYouDo({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can, orgName } = useOrgRole(orgId);
  const { toast } = useToast();
  const save = useSaveSettings(orgId, data.profile.version);
  const [turningOff, setTurningOff] = useState<Capability | null>(null);
  const [open, setOpen] = useState<ReturnType<typeof openItems>>([]);
  const { canSponsor, canHost, isPublic, status } = data.profile;
  const active = status === "ACTIVE";
  const base = `/dashboard/organization/${orgId}`;

  const set = (field: string, value: boolean) =>
    save.mutate(
      { [field]: value },
      {
        onSuccess: () => toast({ title: "Saved" }),
        onError: (error) =>
          toast({
            title: "Not saved",
            description: refusalText(error),
            variant: "destructive",
          }),
      },
    );
  const capability = (field: Capability) => (on: boolean) =>
    on ? set(field, true) : setTurningOff(field);
  const locked = !active || save.isPending;

  return (
    <Panel title="What you do here">
      <ul className="divide-y divide-border">
        <SwitchRow
          title="Pay for members’ sessions"
          detail="Turning it off needs an empty wallet, no unpaid invoice and nobody on a program."
          checked={canSponsor}
          disabled={locked}
          onChange={capability("canSponsor")}
        />
        <SwitchRow
          title="Host experts"
          detail="Your experts give sessions and you get a share."
          checked={canHost}
          disabled={locked}
          onChange={capability("canHost")}
        />
        {canHost && (
          <SwitchRow
            title="Show on Explore"
            detail={
              active
                ? `Anyone can find ${orgName} and what it offers.`
                : "Opens once we’ve checked your organisation."
            }
            checked={isPublic}
            disabled={locked || !can("settings.ownerFields")}
            onChange={(on) => set("isPublic", on)}
          />
        )}
      </ul>
      {turningOff && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setTurningOff(null)}
          {...TURN_OFF[turningOff]}
          confirmLabel="Turn it off"
          tone="destructive"
          onConfirm={async () => {
            try {
              await save.mutateAsync({ [turningOff]: false });
            } catch (error) {
              const items = openItems(error, base);
              if (items.length === 0) throw new Error(refusalText(error));
              setOpen(items);
            }
          }}
        />
      )}
      {open.length > 0 && (
        <Blocked
          title="You can’t turn this off yet"
          description="Finish these first."
          blockers={open}
          onClose={() => setOpen([])}
        />
      )}
    </Panel>
  );
}

/** The team turned the organisation down: why, and sending it again. */
function Declined({
  orgId,
  data,
}: Readonly<{ orgId: string; data: OrgSettings }>) {
  const { can } = useOrgRole(orgId);
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [sending, setSending] = useState(false);
  const { status, verificationRejectedAt, verificationReason } = data.profile;
  if (status !== "PENDING_VERIFICATION" || !verificationRejectedAt) return null;
  const resubmit = async () => {
    setSending(true);
    try {
      await sendJson(orgApi(orgId, "verification/resubmit"), "POST");
      await queryClient.invalidateQueries({ queryKey: settingsKey(orgId) });
      toast({ title: "Sent. We’ll look again." });
    } catch (error) {
      toast({
        title: "Not sent",
        description: refusalText(error),
        variant: "destructive",
      });
    } finally {
      setSending(false);
    }
  };
  return (
    <Note
      action={
        can("settings.verification.resubmit") && (
          <Button
            className="min-h-10"
            disabled={sending}
            onClick={() => void resubmit()}
          >
            {sending ? "Sending…" : "Send it again"}
          </Button>
        )
      }
    >
      <strong className="font-semibold">
        We couldn’t confirm your organisation.
      </strong>{" "}
      {verificationReason
        ? `We said: “${verificationReason}”. Put it right below, then send it again.`
        : "Check your details below, then send it again."}
    </Note>
  );
}

export function ProfilePanel({ orgId }: Readonly<{ orgId: string }>) {
  const { can } = useOrgRole(orgId);
  const details = useQuery({
    queryKey: orgDetailsQueryKey(orgId),
    queryFn: () => fetchOrgDetails(orgId),
    staleTime: 60_000,
  }).data?.organization;
  return (
    <WithSettings orgId={orgId}>
      {(data) => (
        <div className="space-y-6">
          <Declined orgId={orgId} data={data} />
          <ProfileForm orgId={orgId} data={data} />
          <Panel title="Pictures">
            <PanelRows>
              <Picture
                orgId={orgId}
                asset="logo"
                url={details?.logo ?? null}
                initial={data.organization.name.slice(0, 1).toUpperCase()}
              />
              <Picture
                orgId={orgId}
                asset="banner"
                url={details?.bannerImage ?? null}
                initial=""
              />
            </PanelRows>
          </Panel>
          {can("settings.ownerFields") ? (
            <WhatYouDo orgId={orgId} data={data} />
          ) : (
            <p className="text-sm text-muted-foreground">
              Only an owner can change what the organisation does here.{" "}
              <Link
                href={`/dashboard/organization/${orgId}/members`}
                className="font-medium text-foreground underline underline-offset-4"
              >
                See who the owners are
              </Link>
            </p>
          )}
        </div>
      )}
    </WithSettings>
  );
}
