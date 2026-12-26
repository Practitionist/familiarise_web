"use client";

/**
 * Settings › Domains and sign-in: the email domains the organisation has proved
 * are its own, and the work accounts people sign in with. Only an owner changes
 * them; the DNS value comes only to an owner.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { ConfirmDialog } from "@/components/dashboard/ConfirmDialog";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ErrorState } from "@/components/dashboard/ErrorState";
import { TextField, TwoFields } from "@/components/dashboard/form/fields";
import { More } from "@/components/dashboard/form/parts";
import { KeyValueList } from "@/components/dashboard/Section";
import { Panel, PanelRow, PanelRows } from "@/components/dashboard/Panel";
import { PanelRowsSkeleton } from "@/components/dashboard/PanelRowsSkeleton";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import {
  getJson,
  orgApi,
  refusalText,
  sendJson,
} from "@/lib/dashboard/org-commerce/request";
import type { Tone } from "@/lib/ui/tone";
import {
  CreateSsoProviderPayloadSchema,
  PatchSsoSettingsPayloadSchema,
  SsoSettingsResponseSchema,
  UpdateSsoProviderPayloadSchema,
  type SsoSettingsResponse,
} from "@/schemas/organizations";
import { useOrgRole } from "../useOrgRole";
import { FormDialog, SwitchRow } from "./parts";

const claimSchema = z.object({
  id: z.string(),
  domain: z.string(),
  /** Sent only to an owner. */
  verificationToken: z.string().nullable(),
  verifiedAt: z.string().nullable(),
});
type DomainClaim = z.output<typeof claimSchema>;
export const domainClaimsSchema = z.object({ data: z.array(claimSchema) });

export const domainsKey = (orgId: string) => ["org-domain-claims", orgId];
const ssoKey = (orgId: string) => ["org-sso", orgId];

type Provider = SsoSettingsResponse["providers"][number];

const domainPath = (domain: string) =>
  `domain-claims/${encodeURIComponent(domain)}`;

const domainsOf = (text: string) =>
  text
    .split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);

/** A sign-in service by the name people know it by, from its own address. */
export function serviceName(issuer: string): string {
  let host = issuer;
  try {
    host = new URL(issuer).hostname;
  } catch {
    return issuer;
  }
  if (host === "accounts.google.com") return "Google Workspace";
  if (host === "login.microsoftonline.com") return "Microsoft Entra";
  if (host.endsWith(".okta.com")) return "Okta";
  return host;
}

function serviceStatus(p: Provider): { label: string; tone: Tone } {
  if (!p.domainVerified) return { label: "We’re checking it", tone: "caution" };
  return p.provenAt
    ? { label: "Working", tone: "success" }
    : { label: "Sign in with it once", tone: "info" };
}

/** Adds a domain, then shows the DNS record that proves it until it is found. */
function DomainDialog({
  orgId,
  claim,
  onClose,
}: Readonly<{
  orgId: string;
  /** A domain already added and waiting for its record. */
  claim: DomainClaim | null;
  onClose: () => void;
}>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [domain, setDomain] = useState("");
  const [added, setAdded] = useState(claim);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: domainsKey(orgId) });
  const add = useMutation({
    mutationFn: async () =>
      z.object({ domainClaim: claimSchema }).parse(
        await sendJson(orgApi(orgId, "domain-claims"), "POST", {
          domain: domain.trim().toLowerCase(),
        }),
      ).domainClaim,
    onSuccess: async (created) => {
      setAdded(created);
      await refresh();
    },
  });
  const check = useMutation({
    mutationFn: (name: string) =>
      sendJson(orgApi(orgId, `${domainPath(name)}/verify`), "POST"),
    onSuccess: async (_answer, name) => {
      await refresh();
      toast({
        title: `${name} is yours`,
        description: "You can now add a sign-in service for it.",
      });
      onClose();
    },
  });
  const failed = added ? check.error : add.error;
  return (
    <FormDialog
      title={added ? "Prove it’s yours" : "Add a domain"}
      description="We check it’s yours with a DNS record."
      cancelLabel={added ? "Later" : "Cancel"}
      submitLabel={added ? "Check now" : "Next"}
      pendingLabel={added ? "Checking…" : "Adding…"}
      isPending={add.isPending || check.isPending}
      canSubmit={added !== null || domain.trim() !== ""}
      problem={failed ? refusalText(failed) : null}
      onSubmit={() => (added ? check.mutate(added.domain) : add.mutate())}
      onClose={onClose}
    >
      {added ? (
        <>
          <p className="text-sm text-muted-foreground">
            Whoever looks after {added.domain} adds this record where the domain
            is managed. It can take a few minutes to show.
          </p>
          <KeyValueList
            items={[
              { label: "Type", value: "TXT" },
              {
                label: "Name",
                value: (
                  <code className="break-all text-[13px]">
                    _familiarise-verify.{added.domain}
                  </code>
                ),
              },
              {
                label: "Value",
                value: (
                  <code className="break-all text-[13px]">
                    {added.verificationToken ??
                      "Remove this domain and add it again to get a new value."}
                  </code>
                ),
              },
            ]}
          />
        </>
      ) : (
        <TextField
          label="Domain"
          value={domain}
          onChange={setDomain}
          placeholder="yourcompany.com"
          hint="The part after the @ in your people’s email addresses."
          maxLength={253}
        />
      )}
    </FormDialog>
  );
}

function Domains({
  orgId,
  canEdit,
}: Readonly<{ orgId: string; canEdit: boolean }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [open, setOpen] = useState<DomainClaim | "new" | null>(null);
  const [removing, setRemoving] = useState<DomainClaim | null>(null);
  const claims = useQuery({
    queryKey: domainsKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "domain-claims"), domainClaimsSchema),
  });
  let body: ReactNode;
  if (claims.isError && !claims.data) {
    body = (
      <ErrorState
        title="We couldn’t load your domains"
        onRetry={() => void claims.refetch()}
      />
    );
  } else if (!claims.data) {
    body = <PanelRowsSkeleton titled={false} />;
  } else if (claims.data.data.length === 0) {
    body = (
      <EmptyState
        className="px-5"
        title="No domains yet"
        description="Add the domain your people’s email addresses use. You need one for sign-in with a work account."
      />
    );
  } else {
    body = (
      <PanelRows>
        {claims.data.data.map((c) => (
          <PanelRow
            key={c.id}
            title={c.domain}
            detail={
              c.verifiedAt ? "Proved to be yours" : "Waiting for the DNS record"
            }
            status={
              <StatusBadge
                withDot
                {...(c.verifiedAt
                  ? { label: "Yours", tone: "success" }
                  : { label: "Not checked yet", tone: "caution" })}
              />
            }
            actions={
              canEdit && (
                <>
                  {!c.verifiedAt && (
                    <Button
                      variant="outline"
                      className="min-h-10"
                      aria-label={`Check it: ${c.domain}`}
                      onClick={() => setOpen(c)}
                    >
                      Check it
                    </Button>
                  )}
                  <More
                    label={`More for ${c.domain}`}
                    items={[
                      {
                        label: "Remove",
                        destructive: true,
                        onSelect: () => setRemoving(c),
                      },
                    ]}
                  />
                </>
              )
            }
          />
        ))}
      </PanelRows>
    );
  }
  return (
    <Panel
      title="Domains"
      action={
        canEdit && (
          <Button
            variant="ghost"
            className="min-h-10"
            onClick={() => setOpen("new")}
          >
            Add a domain
          </Button>
        )
      }
    >
      {body}
      {open && (
        <DomainDialog
          orgId={orgId}
          claim={open === "new" ? null : open}
          onClose={() => setOpen(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setRemoving(null)}
          title={`Remove ${removing.domain}?`}
          description="Signing in with a work account stops for this domain straight away."
          confirmLabel="Remove"
          tone="destructive"
          onConfirm={async () => {
            try {
              await sendJson(
                orgApi(orgId, domainPath(removing.domain)),
                "DELETE",
              );
            } catch (error) {
              throw new Error(refusalText(error));
            }
            await queryClient.invalidateQueries({
              queryKey: domainsKey(orgId),
            });
            toast({ title: `${removing.domain} is removed` });
          }}
        />
      )}
    </Panel>
  );
}

const BLANK = {
  domains: "",
  issuer: "",
  clientId: "",
  clientSecret: "",
  discoveryEndpoint: "",
};

function AddServiceDialog({
  orgId,
  onClose,
}: Readonly<{ orgId: string; onClose: () => void }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [form, setForm] = useState(BLANK);
  const [problem, setProblem] = useState<string | null>(null);
  const set = (key: keyof typeof BLANK) => (value: string) =>
    setForm((f) => ({ ...f, [key]: value }));
  const add = useMutation({
    mutationFn: (body: z.output<typeof CreateSsoProviderPayloadSchema>) =>
      sendJson(orgApi(orgId, "sso/providers"), "POST", body),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ssoKey(orgId) });
      toast({
        title: "Added. We’ll check it soon.",
        description:
          "Copy its setup address into your sign-in service in the meantime.",
      });
      onClose();
    },
    onError: (error) => setProblem(refusalText(error)),
  });
  const submit = () => {
    const parsed = CreateSsoProviderPayloadSchema.safeParse({
      domains: domainsOf(form.domains),
      issuer: form.issuer.trim(),
      providerType: "oidc",
      oidcConfig: {
        clientId: form.clientId.trim(),
        clientSecret: form.clientSecret.trim(),
        discoveryEndpoint: form.discoveryEndpoint.trim(),
      },
    });
    if (!parsed.success) {
      setProblem(
        "Fill in every box. The discovery address starts with https://.",
      );
      return;
    }
    setProblem(null);
    add.mutate(parsed.data);
  };
  return (
    <FormDialog
      title="Add a sign-in service"
      description="Your IT team has these details. We check it before anyone can use it."
      submitLabel="Add it"
      pendingLabel="Adding…"
      isPending={add.isPending}
      problem={problem}
      onSubmit={submit}
      onClose={onClose}
    >
      <TextField
        label="Domains it signs in"
        value={form.domains}
        onChange={set("domains")}
        placeholder="yourcompany.com"
        hint="Only domains you’ve proved are yours. Put a comma between two."
      />
      <TextField
        label="Service address (issuer)"
        type="url"
        value={form.issuer}
        onChange={set("issuer")}
        placeholder="https://"
      />
      <TwoFields>
        <TextField
          label="Client ID"
          value={form.clientId}
          onChange={set("clientId")}
          autoComplete="off"
        />
        <TextField
          label="Client secret"
          type="password"
          value={form.clientSecret}
          onChange={set("clientSecret")}
          autoComplete="new-password"
        />
      </TwoFields>
      <TextField
        label="Discovery address"
        type="url"
        value={form.discoveryEndpoint}
        onChange={set("discoveryEndpoint")}
        placeholder="https://"
        hint="It usually ends in /.well-known/openid-configuration."
      />
    </FormDialog>
  );
}

function SecretDialog({
  orgId,
  provider,
  onClose,
}: Readonly<{ orgId: string; provider: Provider; onClose: () => void }>) {
  const { toast } = useToast();
  const [secret, setSecret] = useState("");
  const change = useMutation({
    mutationFn: () =>
      sendJson(
        orgApi(orgId, `sso/providers/${provider.providerId}`),
        "PATCH",
        UpdateSsoProviderPayloadSchema.parse({ clientSecret: secret.trim() }),
      ),
    onSuccess: () => {
      toast({ title: "Secret changed", description: "It works from now." });
      onClose();
    },
  });
  return (
    <FormDialog
      title="Change the secret"
      description={`Paste the new one from ${serviceName(provider.issuer)}. Nothing else changes.`}
      submitLabel="Change it"
      pendingLabel="Changing…"
      isPending={change.isPending}
      canSubmit={secret.trim() !== ""}
      problem={change.isError ? refusalText(change.error) : null}
      onSubmit={() => change.mutate()}
      onClose={onClose}
    >
      <TextField
        label="New client secret"
        type="password"
        value={secret}
        onChange={setSecret}
        autoComplete="new-password"
      />
    </FormDialog>
  );
}

function Services({
  orgId,
  canEdit,
  providers,
}: Readonly<{ orgId: string; canEdit: boolean; providers: Provider[] }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [adding, setAdding] = useState(false);
  const [secretFor, setSecretFor] = useState<Provider | null>(null);
  const [removing, setRemoving] = useState<Provider | null>(null);
  const copy = async (p: Provider) => {
    try {
      await navigator.clipboard.writeText(p.callbackUrl);
      toast({
        title: "Setup address copied",
        description: `Paste it into ${serviceName(p.issuer)} as the redirect address.`,
      });
    } catch {
      toast({
        title: "Not copied. Here it is:",
        description: p.callbackUrl,
        variant: "destructive",
      });
    }
  };
  return (
    <Panel
      title="Sign-in services"
      action={
        canEdit && (
          <Button
            variant="ghost"
            className="min-h-10"
            onClick={() => setAdding(true)}
          >
            Add one
          </Button>
        )
      }
    >
      {providers.length === 0 ? (
        <EmptyState
          className="px-5"
          title="No sign-in service yet"
          description="Connect the one your people already use, such as Google Workspace or Okta."
        />
      ) : (
        <PanelRows>
          {providers.map((p) => (
            <PanelRow
              key={p.id}
              title={serviceName(p.issuer)}
              detail={
                <>
                  {domainsOf(p.domain).join(", ")}
                  {p.domainVerified &&
                    !p.provenAt &&
                    " · An owner signs in with it once to show it works"}
                </>
              }
              status={<StatusBadge withDot {...serviceStatus(p)} />}
              actions={
                canEdit && (
                  <More
                    label={`More for ${serviceName(p.issuer)}`}
                    items={[
                      {
                        label: "Copy setup address",
                        onSelect: () => void copy(p),
                      },
                      {
                        label: "Change the secret",
                        onSelect: () => setSecretFor(p),
                      },
                      {
                        label: "Remove",
                        destructive: true,
                        onSelect: () => setRemoving(p),
                      },
                    ]}
                  />
                )
              }
            />
          ))}
        </PanelRows>
      )}
      {adding && (
        <AddServiceDialog orgId={orgId} onClose={() => setAdding(false)} />
      )}
      {secretFor && (
        <SecretDialog
          orgId={orgId}
          provider={secretFor}
          onClose={() => setSecretFor(null)}
        />
      )}
      {removing && (
        <ConfirmDialog
          open
          onOpenChange={(next) => !next && setRemoving(null)}
          title={`Remove ${serviceName(removing.issuer)}?`}
          description="People who sign in with it can’t get in that way any more. This can’t be undone."
          confirmLabel="Remove"
          tone="destructive"
          requireTyped={domainsOf(removing.domain)[0]}
          onConfirm={async () => {
            try {
              await sendJson(
                orgApi(orgId, `sso/providers/${removing.providerId}`),
                "DELETE",
              );
            } catch (error) {
              throw new Error(refusalText(error));
            }
            await queryClient.invalidateQueries({ queryKey: ssoKey(orgId) });
          }}
        />
      )}
    </Panel>
  );
}

function OnlyWorkAccounts({
  orgId,
  data,
}: Readonly<{ orgId: string; data: SsoSettingsResponse }>) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const on = data.settings.enforceSSO;
  const proven = data.providers.filter((p) => p.domainVerified && p.provenAt);
  const domains = proven.flatMap((p) => domainsOf(p.domain)).join(", ");
  const save = useMutation({
    mutationFn: (enforceSSO: boolean) =>
      sendJson(
        orgApi(orgId, "sso"),
        "PATCH",
        PatchSsoSettingsPayloadSchema.parse({ enforceSSO }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ssoKey(orgId) }),
  });
  let detail =
    "First connect a sign-in service, wait for our check, and sign in with it once as an owner.";
  if (on) detail = `Passwords don’t work for ${domains || "your domains"}.`;
  else if (proven.length > 0) {
    detail = `Passwords stop working for ${domains}, and everyone else there is signed out.`;
  }
  return (
    <Panel>
      <ul>
        <SwitchRow
          title="Only allow sign-in with a work account"
          detail={detail}
          checked={on}
          disabled={save.isPending || (!on && proven.length === 0)}
          onChange={(next) => {
            if (next) {
              setAsking(true);
              return;
            }
            save.mutate(false, {
              onSuccess: () => toast({ title: "Passwords work again" }),
              onError: (error) =>
                toast({
                  title: "Not saved",
                  description: refusalText(error),
                  variant: "destructive",
                }),
            });
          }}
        />
      </ul>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Only allow work accounts?"
        description={`Everyone else at ${domains} is signed out now, and passwords stop working for them. You stay signed in.`}
        confirmLabel="Turn it on"
        onConfirm={async () => {
          try {
            await save.mutateAsync(true);
          } catch (error) {
            throw new Error(refusalText(error));
          }
          toast({ title: "Only work accounts can sign in now" });
        }}
      />
    </Panel>
  );
}

export function SignInPanel({ orgId }: Readonly<{ orgId: string }>) {
  const canEdit = useOrgRole(orgId).can("identity.manage");
  const sso = useQuery({
    queryKey: ssoKey(orgId),
    queryFn: () => getJson(orgApi(orgId, "sso"), SsoSettingsResponseSchema),
  });
  return (
    <div className="space-y-6">
      <Domains orgId={orgId} canEdit={canEdit} />
      {sso.data ? (
        <>
          <Services
            orgId={orgId}
            canEdit={canEdit}
            providers={sso.data.providers}
          />
          {canEdit && <OnlyWorkAccounts orgId={orgId} data={sso.data} />}
          <p className="text-sm text-muted-foreground">
            Someone who signs in this way for the first time joins as a learner.
            Give them another role on Members.
          </p>
        </>
      ) : sso.isError ? (
        <ErrorState
          title="We couldn’t load your sign-in services"
          onRetry={() => void sso.refetch()}
        />
      ) : (
        <PanelRowsSkeleton />
      )}
      {!canEdit && (
        <p className="text-sm text-muted-foreground">
          Only an owner can change sign-in.
        </p>
      )}
    </div>
  );
}
