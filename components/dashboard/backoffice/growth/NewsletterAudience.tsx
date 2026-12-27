"use client";

import { NewsletterMailingListMemberSource } from "@prisma/client";

import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { BROADCAST_ROLES } from "@/lib/newsletter/broadcast-audience";
import { humanizeEnum } from "@/lib/ui/tone";

import { ROLE_LABELS } from "./newsletter-requests";

export const EVERYONE = "all";

const SOURCES = Object.values(NewsletterMailingListMemberSource);

/** Who a newsletter goes to: sign-up sources, the kind of account and tags. */
export function NewsletterAudience({
  sources,
  role,
  tags,
  onSourcesChange,
  onRoleChange,
  onTagsChange,
  onTagsCommit,
}: Readonly<{
  sources: NewsletterMailingListMemberSource[];
  role: string;
  tags: string;
  onSourcesChange: (sources: NewsletterMailingListMemberSource[]) => void;
  onRoleChange: (role: string) => void;
  onTagsChange: (tags: string) => void;
  /** Called when the tags field loses focus, so the count is not redone per keystroke. */
  onTagsCommit: () => void;
}>) {
  const toggleSource = (
    source: NewsletterMailingListMemberSource,
    checked: boolean,
  ) =>
    onSourcesChange(
      checked
        ? [...sources, source]
        : sources.filter((value) => value !== source),
    );
  return (
    <div className="grid gap-4 sm:grid-cols-3">
      <div className="space-y-2">
        <p className="text-sm font-medium">Joined the list through</p>
        <div className="space-y-1.5">
          {SOURCES.map((source) => (
            <label
              key={source}
              className="flex min-h-8 items-center gap-2 text-sm"
            >
              <Checkbox
                checked={sources.includes(source)}
                onCheckedChange={(checked) =>
                  toggleSource(source, checked === true)
                }
              />
              {humanizeEnum(source)}
            </label>
          ))}
        </div>
        <p className="text-[13px] text-muted-foreground">
          None ticked means all of them.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="newsletter-role">Who</Label>
        <Select value={role} onValueChange={onRoleChange}>
          <SelectTrigger id="newsletter-role">
            <SelectValue placeholder="Everyone" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={EVERYONE}>Everyone</SelectItem>
            {BROADCAST_ROLES.map((value) => (
              <SelectItem key={value} value={value}>
                {ROLE_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="space-y-2">
        <Label htmlFor="newsletter-tags">Tags</Label>
        <Input
          id="newsletter-tags"
          value={tags}
          onChange={(event) => onTagsChange(event.target.value)}
          onBlur={onTagsCommit}
          placeholder="beta, india"
        />
        <p className="text-[13px] text-muted-foreground">
          Put a comma between them. Anyone with one of them gets it.
        </p>
      </div>
    </div>
  );
}
