"use client";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { format, formatDuration, intervalToDuration } from "date-fns";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import {
  Attachment,
  useChatContext,
  useMessageContext,
  useMessageComposerController,
} from "stream-chat-react";
import {
  SmileIcon,
  ReplyIcon,
  MoreHorizontalIcon,
  EditIcon,
  Trash2Icon,
  CheckIcon,
  XIcon,
  FlagIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { z } from "zod";
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { useMediaQuery } from "@/hooks/use-media-query";
import { cn } from "@/utils/tailwind";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  isSupportStreamUser,
  SUPPORT_STREAM_USER_NAME,
} from "@/lib/stream/support-user";
import { SystemMessage } from "./SystemMessage";
import { LEGACY_BOOKING_CONTEXT_USER_ID } from "@/lib/stream/system-users";
import { BOOKING_TAG_FIELD } from "@/lib/stream/booking-tag";
import { MessageBookingTag } from "./BookingTag";
import { DELETED_MESSAGE_TEXT, isDeletedMessage } from "./utils/channelUtils";

/** Seconds on the channel type; 0 or absent means no limit. */
const messageWindowsSchema = z.object({
  message_edit_window: z.number().int().nonnegative().default(0),
  message_delete_window: z.number().int().nonnegative().default(0),
});
/** Stream's refusal of an edit or delete after the window. */
const windowClosedError = z.object({ code: z.literal(142) });

/** True until `deadline` (epoch ms, null for none), re-rendering when it passes. */
function useBeforeDeadline(deadline: number | null): boolean {
  const [passed, setPassed] = useState<number | null>(null);
  const open =
    deadline === null || (passed !== deadline && Date.now() < deadline);
  useEffect(() => {
    if (deadline === null || !open) return;
    const timer = setTimeout(() => setPassed(deadline), deadline - Date.now());
    return () => clearTimeout(timer);
  }, [deadline, open]);
  return open;
}

/** Whether `url` is one of the links in `text`, not merely the start of a longer one. */
function hasLink(text: string, url: string): boolean {
  return text
    .split(/\s+/)
    .some(
      (word) =>
        word.startsWith(url) &&
        /^[.,;:!?)\]>"']*$/.test(word.slice(url.length)),
    );
}

/** What the client adds to a message it holds; sent back, Stream stores it as custom data. */
const CLIENT_ONLY_FIELDS = [
  "status",
  "member",
  "reaction_groups",
  "deleted_reply_count",
] as const;

function windowSentence(seconds: number): string {
  const length = formatDuration(
    intervalToDuration({ start: 0, end: seconds * 1000 }),
  );
  return `Messages can be changed for ${length} after sending`;
}

export const CustomMessage = () => {
  const { message, handleRetry } = useMessageContext();
  const { client, channel } = useChatContext();
  const messageComposer = useMessageComposerController();
  const { toast } = useToast();
  const isMyMessage = message.user?.id === client.userID;
  // Keyed on the author id only: a custom message field is user-writable.
  const isSupportMessage = isSupportStreamUser(message.user?.id);
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showMoreOptions, setShowMoreOptions] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [editText, setEditText] = useState(message.text || "");
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  // Hover is the ONLY way these actions were reachable, so on a touch device
  // react/reply/edit/delete/report did not exist at all (#1134). Default to
  // the hover shape on the server so desktop hydrates without a flash.
  //
  // Both halves are needed. `(pointer: fine)` alone matches devices with a
  // precise pointer and NO hover — a stylus, some TV remotes — where
  // `group-hover` can never fire, so the floating toolbar would stay
  // transparent and the actions would be unreachable all over again. Hover
  // capability is the thing actually being branched on; pointer precision only
  // decides whether the small hit targets are usable.
  const isFinePointer = useMediaQuery(
    "(hover: hover) and (pointer: fine)",
    true,
  );
  // The open editor, which grows with its text.
  const editorRef = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.style.height = "auto";
    const borders = editor.offsetHeight - editor.clientHeight;
    editor.style.height = `${editor.scrollHeight + borders}px`;
  }, [isEditing, editText]);
  // Touch shows a bubble's actions only after a tap on it; a tap elsewhere hides them.
  const [actionsOpen, setActionsOpen] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!actionsOpen) return;
    const closeOutside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !rowRef.current?.contains(event.target)
      ) {
        setActionsOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [actionsOpen]);

  const windows = messageWindowsSchema.safeParse(channel?.getConfig() ?? {});
  const editWindow = windows.data?.message_edit_window ?? 0;
  // Stream exempts a holder of delete-any-message from the delete window.
  const deleteWindow = channel?.data?.own_capabilities?.includes(
    "delete-any-message",
  )
    ? 0
    : (windows.data?.message_delete_window ?? 0);
  const sentAt =
    isMyMessage && message.created_at
      ? new Date(message.created_at).getTime()
      : null;
  const canEdit = useBeforeDeadline(
    sentAt && editWindow ? sentAt + editWindow * 1000 : null,
  );
  const canDelete = useBeforeDeadline(
    sentAt && deleteWindow ? sentAt + deleteWindow * 1000 : null,
  );

  // Map Stream reaction types to actual emoji characters
  const reactionTypeToEmoji: Record<string, string> = {
    like: "👍",
    love: "❤️",
    haha: "😂",
    wow: "😮",
    sad: "😢",
    angry: "😠",
    "thumbs-up": "👍",
    "thumbs-down": "👎",
    heart: "❤️",
    fire: "🔥",
    clap: "👏",
    "100": "💯",
    celebrate: "🎉",
    rocket: "🚀",
    eyes: "👀",
    thinking: "🤔",
    plus_one: "👍",
    smile: "😄",
  };

  // Quick reactions for the picker
  const quickReactions = [
    "like",
    "love",
    "haha",
    "wow",
    "sad",
    "angry",
    "fire",
    "clap",
  ];

  // Check if the message has text content
  const hasText = !!message.text?.trim();
  // Check if the message has attachments
  const hasAttachments =
    !!message.attachments && message.attachments.length > 0;

  const isDeleted = isDeletedMessage(message);

  // Check if this message is a reply to another message
  const hasQuotedMessage = !!message.quoted_message;

  // Message fields are user-writable: only the id is read, and the tag renders from the server's answer.
  const taggedField: unknown = message[BOOKING_TAG_FIELD];
  const bookingAppointmentId =
    channel?.type === "messaging" && typeof taggedField === "string"
      ? taggedField
      : null;

  // The retired server-posted booking cards stay hidden.
  if (message.user?.id === LEGACY_BOOKING_CONTEXT_USER_ID) return null;

  if (message.type === "system" && !isDeleted) {
    return <SystemMessage message={message} />;
  }

  // Avoid rendering empty messages
  if (!hasText && !hasAttachments && !isDeleted) {
    return null;
  }

  // Show deleted message placeholder
  if (isDeleted) {
    return (
      <div
        className={`flex items-end ${isMyMessage ? "justify-end" : "justify-start"} mb-4`}
      >
        <div className="italic text-muted-foreground text-sm px-3 py-2">
          {DELETED_MESSAGE_TEXT}
        </div>
      </div>
    );
  }

  // The menu closes itself on select, so these handlers only do their own work.
  const handleEditClick = () => {
    setIsEditing(true);
    setEditText(message.text || "");
    setActionsOpen(false);
  };

  const explainFailure = (
    error: unknown,
    action: "edit" | "delete",
    seconds: number,
  ) => {
    const late = windowClosedError.safeParse(error).success;
    const tooLate = seconds
      ? `${windowSentence(seconds)}.`
      : "It is too long since this message was sent.";
    const failed = action === "edit" ? "Edit failed" : "Delete failed";
    toast({
      title: late ? `Too late to ${action}` : failed,
      description: late
        ? tooLate
        : `Could not ${action} the message. Please try again.`,
      variant: "destructive",
    });
    return late;
  };

  const handleEditSave = async () => {
    if (!client || !editText.trim()) return;
    // An update replaces the message, so all of it goes back with the new text.
    const edited = {
      ...message,
      text: editText,
      // A preview whose link was edited out goes with it.
      attachments: message.attachments?.filter(
        (a) => !a.og_scrape_url || hasLink(editText, a.og_scrape_url),
      ),
    };
    for (const field of CLIENT_ONLY_FIELDS) {
      Reflect.deleteProperty(edited, field);
    }
    try {
      await client.updateMessage(edited);
      setIsEditing(false);
    } catch (error) {
      // A late edit can never succeed, so the editor closes on the sent text.
      if (explainFailure(error, "edit", editWindow)) handleEditCancel();
    }
  };

  const handleEditCancel = () => {
    setIsEditing(false);
    setEditText(message.text || "");
  };

  const handleDeleteClick = () => {
    setShowDeleteDialog(true);
  };

  const handleDeleteConfirm = async () => {
    if (!client) return;
    try {
      await client.deleteMessage(message.id);
    } catch (error) {
      explainFailure(error, "delete", deleteWindow);
    }
    setShowDeleteDialog(false);
  };

  const handleReactionClick = async (reactionType: string) => {
    if (!channel) return;
    try {
      await channel.sendReaction(message.id, { type: reactionType });
    } catch {
      toast({
        title: "Reaction failed",
        description: "Could not add reaction. Please try again.",
        variant: "destructive",
      });
    }
  };

  // WhatsApp/Telegram style reply - sets the message as quoted for the input
  const handleReplyClick = () => {
    // Use Stream Chat's MessageComposer controller API to set quoted message
    messageComposer.setQuotedMessage(message);
    setActionsOpen(false);
  };

  const touchActionsVisible =
    !isFinePointer && (actionsOpen || showEmojiPicker || showMoreOptions);
  const handleBubbleTap = (event: MouseEvent<HTMLDivElement>) => {
    if (isFinePointer) return;
    if (
      event.target instanceof Element &&
      event.target.closest("a, button, input, textarea")
    ) {
      return;
    }
    setActionsOpen((open) => !open);
  };

  // Report a message (flags in Stream + persists to DB)
  const handleReportMessage = async () => {
    if (!client || !message.user?.id) return;
    try {
      // Flag in Stream (flagMessage is on the client, not the channel)
      await client.flagMessage(message.id);

      // Persist to our DB
      const reportResponse = await fetch("/api/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "MESSAGE",
          reason: "Reported message",
          targetUserId: message.user.id,
          contentText: message.text?.substring(0, 500),
          // #1270 — without the message identity, CONTENT_REMOVED had nothing
          // to delete and every report against this author folded into one row
          // whose excerpt was whichever message was reported first.
          streamMessageId: message.id,
          streamChannelCid: channel?.cid,
        }),
      });

      if (!reportResponse.ok) {
        const data = await reportResponse.json().catch(() => ({}));
        throw new Error(data.error || "Failed to submit report");
      }

      toast({
        title: "Message reported",
        description: "Our team will review this message",
      });
    } catch {
      toast({
        title: "Report failed",
        description: "Could not report message. Please try again.",
        variant: "destructive",
      });
    }
  };

  // One toolbar, two placements: floating on hover for a mouse, inline after a
  // tap on the bubble for touch. Both are Radix now, which brings Escape, a focus trap
  // and focus return that the hand-rolled mousedown-only dropdowns never had.
  const actionToolbar = (
    <div className="flex items-center gap-0.5 rounded-lg border border-border bg-popover shadow-lg">
      {/* React with Emoji */}
      <Popover open={showEmojiPicker} onOpenChange={setShowEmojiPicker}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label="React to message"
            title="React"
            className="rounded-l-lg p-1.5 transition-colors hover:bg-muted"
          >
            <SmileIcon className="h-4 w-4 text-muted-foreground" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          align={isMyMessage ? "end" : "start"}
          className="w-auto p-2"
        >
          <div className="flex gap-1">
            {quickReactions.map((reactionType) => (
              <button
                key={reactionType}
                type="button"
                aria-label={`React with ${reactionType}`}
                title={reactionType}
                onClick={() => {
                  handleReactionClick(reactionType);
                  setShowEmojiPicker(false);
                }}
                className="rounded p-1 text-xl transition-colors hover:bg-muted"
              >
                {reactionTypeToEmoji[reactionType]}
              </button>
            ))}
          </div>
        </PopoverContent>
      </Popover>

      {/* Reply (WhatsApp/Telegram style) */}
      <button
        type="button"
        onClick={handleReplyClick}
        aria-label="Reply to message"
        title="Reply"
        className={cn(
          "p-1.5 transition-colors hover:bg-muted",
          isSupportMessage && "rounded-r-lg",
        )}
      >
        <ReplyIcon className="h-4 w-4 text-muted-foreground" />
      </button>

      {/* More Options (Edit, Delete for own; Report for others). Support
          messages get none: they are staff posts, not a party's. */}
      {!isSupportMessage && (
        <DropdownMenu open={showMoreOptions} onOpenChange={setShowMoreOptions}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="More message options"
              title="More options"
              className="rounded-r-lg p-1.5 transition-colors hover:bg-muted"
            >
              <MoreHorizontalIcon className="h-4 w-4 text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[140px]"
            // The closing menu would take focus back from an editor it opened.
            onCloseAutoFocus={(event) => {
              const editor = editorRef.current;
              if (!editor) return;
              event.preventDefault();
              editor.focus();
              editor.setSelectionRange(
                editor.value.length,
                editor.value.length,
              );
            }}
          >
            {isMyMessage ? (
              <>
                {canEdit && (
                  <DropdownMenuItem onSelect={handleEditClick}>
                    <EditIcon className="mr-2 h-4 w-4" />
                    Edit
                  </DropdownMenuItem>
                )}
                {canDelete && (
                  <DropdownMenuItem
                    onSelect={handleDeleteClick}
                    className="text-destructive focus:text-destructive"
                  >
                    <Trash2Icon className="mr-2 h-4 w-4" />
                    Delete
                  </DropdownMenuItem>
                )}
                {!canEdit && !canDelete && (
                  <DropdownMenuItem disabled className="max-w-[220px]">
                    {windowSentence(Math.max(editWindow, deleteWindow))}
                  </DropdownMenuItem>
                )}
              </>
            ) : (
              <DropdownMenuItem
                onSelect={() => handleReportMessage()}
                className="text-destructive focus:text-destructive"
              >
                <FlagIcon className="mr-2 h-4 w-4" />
                Report Message
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );

  return (
    <div
      ref={rowRef}
      className={`flex items-end ${isMyMessage ? "justify-end" : "justify-start"} mb-4 group relative`}
    >
      {/* Avatar for other users' messages */}
      {!isMyMessage && (
        <Avatar className="mr-2 w-8 h-8 flex-shrink-0">
          <AvatarImage src={message.user?.image} />
          <AvatarFallback>
            {isSupportMessage ? (
              <ShieldCheckIcon
                className="h-4 w-4 text-info"
                aria-hidden="true"
              />
            ) : (
              (message.user?.name?.charAt(0) ??
              message.user?.id?.charAt(0) ??
              "?")
            )}
          </AvatarFallback>
        </Avatar>
      )}

      {/* Touch placement: outside the bubble, on the side away from the edge. */}
      {touchActionsVisible && isMyMessage && (
        <div className="mr-1 shrink-0">{actionToolbar}</div>
      )}

      {/* Message wrapper with hover actions */}
      <div
        className={cn(
          "relative min-w-0",
          isFinePointer ? "max-w-[85%]" : "max-w-[75%]",
          isEditing && "flex-1",
        )}
      >
        {/* Action Toolbar - appears on hover or keyboard focus. `focus-within`
            matters: the buttons stay in the tab order while transparent, so
            without it a keyboard user tabs through invisible controls. */}
        {isFinePointer && (
          <div
            className={cn(
              "absolute bottom-full z-20 mb-1 transition-opacity",
              isMyMessage ? "right-0" : "left-0",
              showEmojiPicker || showMoreOptions
                ? "opacity-100"
                : "opacity-0 focus-within:opacity-100 group-hover:opacity-100",
            )}
          >
            {actionToolbar}
          </div>
        )}

        {/* Message Bubble */}
        <div
          data-testid="message-bubble"
          onClick={handleBubbleTap}
          className={cn(
            "rounded-lg px-3 py-2",
            isMyMessage
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-foreground",
            isSupportMessage && "ring-1 ring-info/30",
          )}
        >
          {/* Quoted/Replied Message (WhatsApp/Telegram style) */}
          {hasQuotedMessage && message.quoted_message && (
            <div
              className={`mb-2 p-2 rounded-md border-l-4 ${
                isMyMessage
                  ? "bg-primary-foreground/15 border-primary-foreground/50"
                  : "bg-background/70 border-border"
              }`}
            >
              <div
                className={`text-xs font-semibold mb-0.5 ${isMyMessage ? "text-primary-foreground/90" : "text-foreground"}`}
              >
                {message.quoted_message.user?.name ||
                  message.quoted_message.user?.id ||
                  "Unknown"}
              </div>
              <div
                className={`text-xs truncate max-w-[250px] ${isMyMessage ? "text-primary-foreground/70" : "text-muted-foreground"}`}
              >
                {isDeletedMessage(message.quoted_message)
                  ? DELETED_MESSAGE_TEXT
                  : message.quoted_message.text || "[Attachment]"}
              </div>
            </div>
          )}

          {/* User Name for other users' messages */}
          {isSupportMessage ? (
            <div className="mb-1">
              <span className="inline-flex items-center gap-1 rounded bg-info/10 px-1.5 py-0.5 text-xs font-semibold text-info">
                <ShieldCheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
                {SUPPORT_STREAM_USER_NAME}
              </span>
            </div>
          ) : (
            !isMyMessage &&
            !hasQuotedMessage && (
              <div className="font-semibold text-sm mb-1">
                {message.user?.name ?? message.user?.id}
              </div>
            )
          )}

          {bookingAppointmentId && channel?.cid && (
            <MessageBookingTag
              appointmentId={bookingAppointmentId}
              cid={channel.cid}
              mine={isMyMessage}
            />
          )}

          {/* Render Attachments if they exist */}
          {hasAttachments && (
            <div
              className={cn(
                "attachments grid gap-2",
                hasText && "mb-1",
                isMyMessage && "chat-own-attachments",
              )}
            >
              {message.attachments?.map((attachment, index) => (
                <div
                  key={`${message.id}-attachment-${index}`}
                  className="attachment-item"
                >
                  <Attachment attachments={[attachment]} />
                </div>
              ))}
            </div>
          )}

          {/* Render Text - show input if editing, otherwise show text */}
          {isEditing ? (
            <div className="flex flex-col gap-2">
              <Textarea
                ref={editorRef}
                aria-label="Edit message"
                rows={1}
                value={editText}
                onChange={(e) => setEditText(e.target.value)}
                className={cn(
                  "max-h-40 min-h-9 w-full min-w-[200px] resize-none",
                  isMyMessage
                    ? "border-primary-foreground/30 bg-primary-foreground/10 text-primary-foreground"
                    : "bg-background text-foreground",
                )}
                onKeyDown={(e) => {
                  // Shift+Enter adds a line; an input method's Enter ends a composition.
                  if (
                    e.key === "Enter" &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    handleEditSave();
                  }
                  if (e.key === "Escape") {
                    handleEditCancel();
                  }
                }}
              />
              <div className="flex gap-1 justify-end">
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={handleEditCancel}
                  className={`h-6 px-2 ${isMyMessage ? "text-primary-foreground hover:bg-primary-foreground/20" : "text-muted-foreground hover:bg-background"}`}
                >
                  <XIcon className="w-3 h-3 mr-1" />
                  Cancel
                </Button>
                <Button
                  size="sm"
                  onClick={handleEditSave}
                  className={`h-6 px-2 ${isMyMessage ? "bg-primary-foreground text-primary hover:bg-primary-foreground/90" : "bg-primary text-primary-foreground hover:bg-primary/90"}`}
                >
                  <CheckIcon className="w-3 h-3 mr-1" />
                  Save
                </Button>
              </div>
            </div>
          ) : (
            hasText && (
              <div className="message-text whitespace-pre-wrap break-words">
                {message.text}
              </div>
            )
          )}

          {/* Reactions display */}
          {message.reaction_counts &&
            Object.keys(message.reaction_counts).length > 0 && (
              <div className="flex flex-wrap gap-1 mt-2">
                {Object.entries(message.reaction_counts).map(
                  ([reactionType, count]) => {
                    const emoji =
                      reactionTypeToEmoji[reactionType] || reactionType;
                    return (
                      <button
                        key={reactionType}
                        type="button"
                        className={`text-sm px-2 py-0.5 rounded-full hover:opacity-80 ${
                          isMyMessage
                            ? "bg-primary-foreground/20"
                            : "bg-background"
                        }`}
                        onClick={() => handleReactionClick(reactionType)}
                        aria-label={`React with ${reactionType} (${count} so far)`}
                        title={`${reactionType} (click to react)`}
                      >
                        {emoji} {count}
                      </button>
                    );
                  },
                )}
              </div>
            )}

          {/* Timestamp — always visible. Hover-revealing it meant a message on
              a touch device never showed a time at all, unlike the WhatsApp
              model this UI copies. */}
          <div
            className={`text-xs mt-1 text-right ${isMyMessage ? "text-primary-foreground/80" : "text-muted-foreground"}`}
          >
            {message.created_at && format(new Date(message.created_at), "p")}
            {message.message_text_updated_at && " · Edited"}
          </div>

          {/* The SDK keeps a failed send in the list with status "failed";
              without this it reads exactly like a delivered message. */}
          {isMyMessage && message.status === "sending" && (
            <div className="mt-0.5 text-right text-xs text-primary-foreground/80">
              Sending…
            </div>
          )}
          {isMyMessage && message.status === "failed" && (
            <div
              role="alert"
              className="mt-0.5 flex items-center justify-end gap-2 text-xs font-semibold text-primary-foreground"
            >
              <span>Not sent</span>
              <button
                type="button"
                className="font-medium underline underline-offset-2"
                onClick={() => void handleRetry(message)}
              >
                Retry
              </button>
            </div>
          )}
        </div>
      </div>

      {touchActionsVisible && !isMyMessage && (
        <div className="ml-1 shrink-0">{actionToolbar}</div>
      )}

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete Message</AlertDialogTitle>
            <AlertDialogDescription>
              Others in this chat will see “This message was deleted”. Our
              support team can still read it if it is part of a report or a
              support case. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConfirm}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Yes, Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
};
