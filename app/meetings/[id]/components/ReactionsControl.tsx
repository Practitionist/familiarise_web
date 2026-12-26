"use client";

import {
  DefaultReactionsMenu,
  defaultReactions,
} from "@stream-io/video-react-sdk";
import { Smile } from "lucide-react";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";

import { BarButton } from "./ui";

/** Stream's own reactions, behind a button with a word. */
export function ReactionsControl({
  className,
}: Readonly<{ className?: string }>) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <BarButton
          label="React"
          className={className}
          icon={<Smile className="h-6 w-6" />}
        />
      </PopoverTrigger>
      <PopoverContent
        side="top"
        aria-label="Reactions"
        className="rm-panel str-video w-auto border-white/15 p-2 text-white"
      >
        <DefaultReactionsMenu reactions={defaultReactions} />
      </PopoverContent>
    </Popover>
  );
}
