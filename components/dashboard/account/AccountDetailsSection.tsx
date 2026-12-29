"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { Camera, Loader2, Upload } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Section } from "@/components/dashboard/Section";
import {
  FieldError,
  SettingsSaveBar,
  invalidProps,
} from "@/components/dashboard/SettingsLayout";
import { useToast } from "@/hooks/use-toast";
import { useSession } from "@/lib/auth-client";
import { fetchWithReauth } from "@/lib/auth/reauth-client";
import {
  actionFailureMessage,
  errorMessageFromBody,
  parseJsonResponse,
} from "@/lib/fetch-helpers";
import {
  uploadImage,
  type ImageUploadProgress,
} from "@/lib/storage/image-upload-client";
import {
  checkImageFile,
  imageAcceptAttr,
  imageUploadErrorMessage,
} from "@/lib/storage/image-upload-policy";
import { ImageUploadStatus } from "@/components/uploads/ImageUploadStatus";
import { sameTimeZone } from "@/utils/schedule/weekly-projection";
import { z } from "zod";

interface Details {
  name: string;
  phone: string;
  address: string;
  timezone: string;
}

const NameRefusalSchema = z.object({
  field: z.literal("name"),
  error: z.string(),
});
const weeklyRowZonesSchema = z.object({
  data: z.array(z.object({ timezone: z.string().nullable() })),
});

const convertWeeklyZoneResponseSchema = z.object({
  data: z.object({ converted: z.number(), timezone: z.string() }),
  uncoveredUpcoming: z
    .object({ count: z.number(), appointmentIds: z.array(z.string()) })
    .optional(),
});

interface WeeklyZonePromptState {
  from: string;
  to: string;
}

/**
 * The one-time question after a profile-zone change: move the weekly hours
 * to the new zone at the same clock times, or keep them where they are.
 */
function WeeklyZonePrompt({
  prompt,
  onClose,
}: Readonly<{
  prompt: WeeklyZonePromptState | null;
  onClose: () => void;
}>) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  const convert = async () => {
    if (!prompt) return;
    setBusy(true);
    try {
      const res = await fetch("/api/scheduling/availability/weekly/zone", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ timezone: prompt.to }),
      });
      const { data, uncoveredUpcoming } = await parseJsonResponse(
        res,
        convertWeeklyZoneResponseSchema,
        "Couldn't convert your weekly hours",
      );
      const uncovered = uncoveredUpcoming?.count ?? 0;
      const sessions =
        uncovered === 1 ? "session now falls" : "sessions now fall";
      toast({
        title:
          data.converted > 0
            ? `Weekly hours now in ${data.timezone}`
            : "No weekly hours needed converting",
        description:
          uncovered > 0
            ? `${uncovered} upcoming ${sessions} outside your published hours — they keep their time; reschedule or cancel from Appointments if needed.`
            : undefined,
      });
      onClose();
    } catch (error) {
      toast({
        title: "Couldn't convert your weekly hours",
        description: actionFailureMessage(error, "Please try again."),
        variant: "destructive",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={prompt !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Convert my weekly hours to {prompt?.to}?</DialogTitle>
          <DialogDescription>
            Your weekly hours are set in {prompt?.from}. Converting keeps the
            same clock times in {prompt?.to}. Keeping them leaves your hours in{" "}
            {prompt?.from}.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={busy}
          >
            Keep in {prompt?.from}
          </Button>
          <Button type="button" onClick={convert} disabled={busy}>
            {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            Convert
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** An IANA zone as it is read: "America/New York". */
export const zoneName = (zone: string) => zone.replaceAll("_", " ");

/** Every IANA zone the browser knows, with the saved one kept if it is not. */
function zoneOptions(current: string): string[] {
  const zones =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  return current && !zones.includes(current) ? [current, ...zones] : zones;
}

/** The avatar picker; `onChange` hears the new public URL, or null once removed. */
export function AvatarEditor({
  image,
  name,
  onChange,
}: Readonly<{
  image: string | null | undefined;
  name: string;
  onChange?: (url: string | null) => void;
}>) {
  const { toast } = useToast();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState<"upload" | "remove" | null>(null);
  const [progress, setProgress] = useState<ImageUploadProgress | null>(null);

  const reset = () => {
    setFile(null);
    setProgress(null);
    if (preview) URL.revokeObjectURL(preview);
    setPreview(null);
  };

  const pick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const next = e.target.files?.[0];
    if (!next) return;
    const refused = checkImageFile("AVATAR", next);
    // A refused pick also drops the earlier one, so Upload cannot send it.
    if (preview) URL.revokeObjectURL(preview);
    if (refused) {
      setFile(null);
      setPreview(null);
      setProgress({
        kind: "rejected",
        message: imageUploadErrorMessage(refused, "AVATAR"),
      });
      return;
    }
    setProgress(null);
    setFile(next);
    setPreview(URL.createObjectURL(next));
  };

  const finish = (title: string) => {
    toast({ title });
    setOpen(false);
    reset();
    router.refresh();
  };

  const upload = async () => {
    if (!file) return;
    setBusy("upload");
    try {
      const url = await uploadImage({ target: "AVATAR" }, file, setProgress);
      onChange?.(url);
      finish("Profile picture updated");
    } catch {
      // The rejected state under the picker names the reason.
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy("remove");
    try {
      const res = await fetch("/api/user/profile-image", { method: "DELETE" });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(errorMessageFromBody(body, "That didn't go through."));
      }
      onChange?.(null);
      finish("Profile picture removed");
    } catch (error) {
      toast({
        title: "Couldn't update your picture",
        description: error instanceof Error ? error.message : undefined,
        variant: "destructive",
      });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex items-center gap-4">
      <Avatar className="h-16 w-16 border border-border">
        <AvatarImage src={image ?? ""} alt="" />
        <AvatarFallback className="text-lg font-semibold">
          {name.charAt(0) || "U"}
        </AvatarFallback>
      </Avatar>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) reset();
        }}
      >
        <DialogTrigger asChild>
          <Button type="button" variant="outline" className="h-10">
            <Camera className="mr-1.5 h-4 w-4" />
            Change photo
          </Button>
        </DialogTrigger>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Profile photo</DialogTitle>
            <DialogDescription>JPEG, PNG or WebP, up to 2MB.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            <div className="flex h-32 w-32 items-center justify-center overflow-hidden rounded-full bg-muted">
              {preview || image ? (
                <Image
                  src={preview ?? image!}
                  alt=""
                  width={128}
                  height={128}
                  className="h-full w-full object-cover"
                  unoptimized={!!preview}
                />
              ) : (
                <Upload className="h-10 w-10 text-muted-foreground" />
              )}
            </div>
            <Input
              type="file"
              accept={imageAcceptAttr("AVATAR")}
              className="max-w-xs"
              aria-label="Choose a photo"
              onChange={pick}
              disabled={busy !== null}
            />
            <div className="w-full max-w-xs">
              <ImageUploadStatus progress={progress} />
            </div>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            {image && (
              <Button
                variant="outline"
                onClick={() => void remove()}
                disabled={busy !== null}
                className="mr-auto"
              >
                {busy === "remove" && (
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                )}
                Remove
              </Button>
            )}
            <DialogClose asChild>
              <Button variant="outline">Cancel</Button>
            </DialogClose>
            <Button
              onClick={() => void upload()}
              disabled={!file || busy !== null}
            >
              {busy === "upload" && (
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
              )}
              Upload
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Name, photo, phone, address and timezone. Saves through `PUT /api/user/:id`.
 * With `timezone` off the field is not shown and the save leaves the stored
 * timezone alone.
 */
export function AccountDetailsSection({
  timezone: asksTimezone = true,
  bare = false,
}: Readonly<{
  timezone?: boolean;
  /** Inside a settings row that already names it: no card and no title. */
  bare?: boolean;
}>) {
  const { data: session } = useSession();
  const { toast } = useToast();
  const user = session?.user;
  const saved = useMemo<Details>(
    () => ({
      name: user?.name ?? "",
      phone: user?.phone ?? "",
      address: user?.address ?? "",
      timezone: user?.timezone ?? "",
    }),
    [user?.name, user?.phone, user?.address, user?.timezone],
  );
  const [baseline, setBaseline] = useState<Details>(saved);
  const [form, setForm] = useState<Details>(saved);
  const [nameError, setNameError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [zonePrompt, setZonePrompt] = useState<WeeklyZonePromptState | null>(
    null,
  );

  // The session lands after first paint; adopt it until the user edits.
  useEffect(() => {
    setBaseline(saved);
    setForm(saved);
  }, [saved]);

  const isDirty = (Object.keys(form) as (keyof Details)[]).some(
    (key) => form[key] !== baseline[key],
  );
  const set = (key: keyof Details) => (value: string) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  // Weekly rows keep their own zone, so a profile-zone change asks once.
  const offerWeeklyZoneConversion = async (
    expertProfileId: string,
    to: string,
  ) => {
    try {
      const res = await fetch(
        `/api/scheduling/availability/weekly?expertProfileId=${encodeURIComponent(expertProfileId)}&limit=100`,
      );
      const { data } = await parseJsonResponse(res, weeklyRowZonesSchema);
      const from = data.find(
        (row) => row.timezone && !sameTimeZone(row.timezone, to),
      )?.timezone;
      if (from) setZonePrompt({ from, to });
    } catch {
      // The availability page's kept-zone note still says where the hours are.
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!user?.id) return;
    if (!form.name.trim()) {
      setNameError("Enter your name.");
      return;
    }
    setNameError(null);
    setIsSaving(true);
    try {
      const res = await fetchWithReauth(`/api/user/${user.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          // An unchanged name is not sent: one saved before today's rule must not block the rest.
          ...(form.name.trim() === baseline.name.trim()
            ? {}
            : { name: form.name.trim() }),
          phone: form.phone,
          address: form.address,
          ...(asksTimezone ? { currentTimezone: form.timezone } : {}),
        }),
      });
      if (!res.ok) {
        const refused = NameRefusalSchema.safeParse(
          await res.json().catch(() => null),
        );
        if (!refused.success) throw new Error("save failed");
        setNameError(refused.data.error);
        return;
      }
      const zoneChanged =
        form.timezone !== "" && form.timezone !== baseline.timezone;
      setBaseline(form);
      toast({ title: "Account details saved" });
      if (zoneChanged && user.expertProfileId) {
        void offerWeeklyZoneConversion(user.expertProfileId, form.timezone);
      }
    } catch {
      toast({
        title: "Couldn't save your details",
        description: "Please try again.",
        variant: "destructive",
      });
    } finally {
      setIsSaving(false);
    }
  };

  const zones = zoneOptions(form.timezone);

  return (
    <Section
      title={bare ? undefined : "Your details"}
      description="How experts and our team see and reach you."
      variant={bare ? "plain" : "card"}
    >
      <form onSubmit={submit} className="space-y-5">
        <AvatarEditor image={user?.image} name={form.name} />
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="account-name">Full name</Label>
            <Input
              id="account-name"
              value={form.name}
              onChange={(e) => set("name")(e.target.value)}
              autoComplete="name"
              {...invalidProps(nameError, "account-name-error")}
            />
            <FieldError id="account-name-error" message={nameError} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="account-email">Email</Label>
            <Input
              id="account-email"
              value={user?.email ?? ""}
              disabled
              readOnly
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="account-phone">Phone</Label>
            <Input
              id="account-phone"
              value={form.phone}
              onChange={(e) => set("phone")(e.target.value)}
              autoComplete="tel"
              placeholder="+91 98765 43210"
            />
          </div>
          {asksTimezone && (
            <div className="space-y-2">
              <Label htmlFor="account-timezone">Timezone</Label>
              <Select
                value={form.timezone || undefined}
                onValueChange={set("timezone")}
              >
                <SelectTrigger id="account-timezone">
                  <SelectValue placeholder="Choose your timezone" />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {zones.map((zone) => (
                    <SelectItem key={zone} value={zone}>
                      {zoneName(zone)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="account-address">Address</Label>
            <Input
              id="account-address"
              value={form.address}
              onChange={(e) => set("address")(e.target.value)}
              autoComplete="street-address"
            />
          </div>
        </div>
        <SettingsSaveBar
          isSaving={isSaving}
          isDirty={isDirty}
          onReset={() => {
            setForm(baseline);
            setNameError(null);
          }}
          guardLeave
        />
      </form>
      <WeeklyZonePrompt
        prompt={zonePrompt}
        onClose={() => setZonePrompt(null)}
      />
    </Section>
  );
}
