# W2-9: A time window for editing and deleting your own chat messages

- Priority P2, size S. Listed in issue #3617 (owner's triage, 18 December 2026: "Adopt").
- Can start only after PR #3604 (`claude/comms-chat-channel`) merges.
- The Stream write happens only after the owner approves the exact change below. Stream is the live, shared app.
- Spec written 19 December 2026. All Stream facts below come from read-only calls made that day.

## 1. Facts

### 1.1 What members can do today

- Live read of `messaging` (DMs) and `team` (event chats and plan team chats): both show `message_edit_window: 0` and `message_delete_window: 0`. Zero means **no limit**. Anyone can edit or delete their own message at any time, for as long as the channel exists.
- On both types, the `user` role holds `update-message-owner` and `delete-message-owner`. Every account has the `user` role (`lib/user.ts:47-59`). Live read of those two permissions: `owner: true`, `level: "channel"`, `owner_resource: "Message"`. In plain words: own messages only.
- On both types, `channel_moderator` holds `update-message` and `delete-message` with no `-owner` suffix. That means **any** message in the channel. The contract removes only ban, slow mode, settings, freeze and member grants from this role (`lib/stream/control-plane-contract.ts:403-409`, `:434-439`). Message moderation is kept on purpose (comment at `:400-402`).
- Who gets `channel_moderator` (on the PR #3604 branch, `lib/stream/chat-channel/desired-state.ts`):
  - Event chat (webinar or class): the host (`:566`), plus collaborators whose role is `CO_HOST`, `CO_INSTRUCTOR` or `MODERATOR` (`:71-75`, `:582`).
  - Plan team chat: the plan owner (`:728`). The other collaborators are plain members.
  - DM: no moderator. Both people are plain members.
- So today a host or co-host can edit or delete **a learner's** message in an event chat, through the API, at any time. Our UI never offers that: it shows Edit and Delete only on your own message (`components/chat/CustomMessage.tsx:371-393`). But the token allows it.
- PR #3604 does not change the contract file. `git diff HEAD origin/claude/comms-chat-channel -- lib/stream/control-plane-contract.ts` is empty. It adds `ChatChannel`, the reconciler and the moderator roles listed above.
- The UI today (`components/chat/CustomMessage.tsx`):
  - Edit calls `client.updateMessage({ id, text })` (`:186-201`). Delete calls `client.deleteMessage(id)` with no `hard` flag, so it is a **soft** delete (`:212-224`).
  - The delete dialog says "Are you sure you want to delete this message? This action cannot be undone" (`:639-659`).
  - The bubble shows the send time only (`:604-608`). It shows **no "edited" mark**.
  - A support message has no menu (`:356-358`).
- The in-call chat on the meeting page does not use Stream chat. It goes through `/api/meetings/[id]/qa` (`app/meetings/[id]/components/useRoomQaAndChat.ts:222-240`). It is out of scope.
- Staff and support are not members holding a Stream role. Every account maps to the Stream role `user`, and operator access goes through audited server routes (`lib/user.ts:47-59`). An organisation operator is in a team chat only as a host or collaborator. In that case the rules for that role apply.

### 1.2 The vendor setting (verified)

- Names: `message_edit_window` and `message_delete_window`. Both are in seconds and live on the **channel type** config, not on the app or a grant. A missing value or 0 means no limit. Source: Stream, "Channel Types", https://getstream.io/chat/docs/react/channel-features/ (fetched 19 December 2026). The live `getChannelType` responses carry both fields, so the setting exists on our plan.
- After the window, editing the text or deleting returns HTTP 403 with Stream code **142** (same page).
- Exempt: anyone with `update-any-message` (for edits) or `delete-any-message` (for deletes) in `own_capabilities`, "such as moderators" (same page). So our `channel_moderator` grants `update-message` and `delete-message` make hosts and co-hosts exempt in event chats and plan team chats.
- Pinning, unpinning and partial updates of custom data keep working after the window (same page).
- A changed window reaches a client on its next channel query (same page).
- Only server code or the dashboard can change it.
- The SDK we pin, `stream-chat` 9.54.4, does not declare these two fields in `UpdateChannelTypeRequest` or `ChannelConfigFields`. It does declare `message_text_updated_at` on a message (`node_modules/stream-chat/dist/types/types.d.ts:683`).

### 1.3 What a deleted or edited message looks like

| Who | Deleted message | Edited message |
|---|---|---|
| The other person | "This message was deleted" in italics (`CustomMessage.tsx:167-178`). Stream keeps the row with `type: "deleted"` and stops serving the text. | The new text, with no "edited" mark today. |
| Staff (support case transcript) | The original text. `lib/support/chat-transcript.ts:54-58` reads it with `show_deleted_message: true` (server only), up to 20 per page (`:27-28`), and marks it `deletedBySender` (`:134-148`). | The current text only. There is no edit flag. |
| A report | The report route reads the message **from Stream on the server** at report time (`app/api/report/route.ts:37-83`). It stores that text as the report's `contentText`, so the snapshot survives a later edit or delete. | Same snapshot: the text as it was when reported. |
| Staff removal (`CONTENT_REMOVED`) | A soft delete too, so evidence survives an appeal. A message the author already deleted counts as done (`lib/moderation/side-effects.ts:873-893`). | n/a |
| 180-day rule | The reconciler hard-deletes the whole channel 180 days after its last session, and never while a message is younger than 180 days (ADR `docs/decisions/2026-12-16-chat-channel-table-and-reconciler.md` §6; `reconcile.ts:536-537`, `hard_delete: true`). Soft-deleted rows go with the channel. Nothing earlier. | Same. |

- Soft or hard: user deletes are soft. Stream allows a hard delete only from the server ("Messages Overview", https://getstream.io/chat/docs/node/send-message/). Our only hard delete is the channel purge at 180 days.
- Edit history: Stream's Message History keeps every version of text, attachments, custom fields and delete state. It is an Enterprise feature behind a flag ("Message History", https://getstream.io/chat/docs/php/message_history). A live read-only `queryMessageHistory` returned HTTP 403, Stream code 17: "this endpoint needs a feature flag, contact support". **We have no edit history today.**

## 2. Research

### 2.1 Indian market

- **WhatsApp** (the reference chat for Indian users):
  - Edit: up to 15 minutes after sending. The message then shows "Edited" (TechCrunch, May 2023: https://techcrunch.com/2023/05/22/whatsapp-now-lets-you-edit-messages-with-a-15-minute-time-limit).
  - Delete for everyone: "about two days". In practice 2 days and 12 hours (60 hours) (TechCrunch, Aug 2022: https://techcrunch.com/2022/08/09/whatsapp-extends-time-limit-to-delete-a-message-to-60-hours; WhatsApp FAQ: https://faq.whatsapp.com/1370476507114859/).
  - The other side sees "This message was deleted".
- **Indian mentoring and tutoring products** (Topmate, Unacademy, Superprof India): I found no public statement of an edit or delete window. Preply (a global tutoring marketplace with many Indian learners) only has forum answers, and they conflict (https://preply.com/en/question/hi-can-i-delete-my-message-with-tutor-72562). No standard can be taken from this segment.

### 2.2 Foreign market

| Product | Edit | Delete | Source |
|---|---|---|---|
| Slack | The admin chooses: any time, never, or a set period | The admin chooses: everyone, or only admins | https://slack.com/help/articles/115004868646 |
| Microsoft Teams | On or off by admin policy; no time window | On or off by admin policy | https://learn.microsoft.com/en-us/microsoftteams/messaging-policies-in-teams |
| Telegram | No limit was found in public sources | No limit in private chats since 2019, for both sides | https://techcrunch.com/2019/03/25/going-going-gone/ |
| Discord | No limit; shows "(edited)" | No limit | https://phandroid.com/2022/10/17/how-to-edit-discord-messages/ (third party) |
| iMessage | 15 minutes, at most 5 edits; the recipient can see earlier versions | Unsend within 2 minutes | https://www.macrumors.com/2022/07/27/ios-16-beta-4-messages-changes/ ; https://appleinsider.com/articles/22/06/06/new-imessage-edit-and-unsend-features-have-15-minute-time-limit |

Marketplaces where chat is evidence in a dispute:

| Product | Edit | Delete | Source |
|---|---|---|---|
| Upwork | Within 1 to 2 hours (its help pages disagree) | Within 1 hour; a "removed" note stays | https://support.upwork.com/hc/en-us/articles/17943213453715 |
| Fiverr | Within 15 minutes, web only; the clock never resets | Within 15 minutes | https://help.fiverr.com/hc/en-us/articles/37552118241809-Using-your-inbox-effectively |
| Airbnb | As often as you like within 15 minutes | Unsend within 24 hours; no other deletion of messages or threads | https://www.airbnb.com/help/article/3558 ; https://www.airbnb.com/help/article/145 |

### 2.3 Better software systems (evidence integrity)

- Edits keep history. iMessage shows recipients the earlier versions. Stream's Message History records every version for staff (Enterprise only).
- Deletes are tombstones. The text is hidden from users but kept for moderation: Stream soft delete plus `show_deleted_message`; Upwork's "removed" note.
- An "edited" mark is visible to the other side (WhatsApp, Discord), so a reader knows the text changed.
- Staff evidence is snapshotted when a report is made, not read later. We already do this.

### 2.4 The standard

- Consumer chat with no money at stake allows long or unlimited windows (Telegram, Discord, Slack by default).
- Where chat can be **evidence**, the windows are short: **edit 15 minutes** (WhatsApp, iMessage, Fiverr, Airbnb), and **delete 15 minutes to 24 hours** (Fiverr 15 minutes, Upwork 1 hour, Airbnb 24 hours). WhatsApp's 60 hours is the outlier.
- Everyone shows an "edited" mark and a "deleted" tombstone.

## 3. Design

### 3.1 Windows (subject to the open questions)

- Edit: **15 minutes** (`message_edit_window: 900`) on `messaging` and `team`.
- Delete: **15 minutes** (`message_delete_window: 900`) on both types.
- The same values on both types. One sentence a user can learn: "You can change or remove a message for 15 minutes after sending it."

### 3.2 Hosts and moderators

- Remove `update-message` (any message) from `channel_moderator`. Nobody needs to rewrite someone else's words. It is also what makes a host exempt from the edit window. The host keeps `update-message-owner` through the `user` role, so they edit their own messages inside the window like everyone else.
- Keep `delete-message` (any message) on `channel_moderator`. A host must be able to remove abuse during a live class. The delete stays soft, so staff still see the text. Side effect: hosts and co-hosts have no delete window for their own messages in event and team chats. This is open question Q3.

### 3.3 Edited mark and history

- Show "Edited" beside the time when `message.message_text_updated_at` is set. Both sides see it.
- Add `editedAt` to the staff transcript row (`lib/support/chat-transcript.ts`), next to `deletedBySender`.
- We cannot keep the earlier text without Stream's Enterprise Message History. Inside a 15-minute window, with report snapshots taken server-side, the gap is small. This is Q4.

### 3.4 Deleted messages and reports

- Deleting stays a soft delete (a tombstone). No hard delete from the client.
- A message reported and then deleted by its author:
  - The report already holds the server-read text (`contentText`).
  - The transcript still shows the original text, marked "deleted by sender".
  - A later staff removal treats "already deleted" as done.
- A message reported and then edited: the report keeps the reported text, and the transcript shows "Edited".
- Nothing new is needed to lock a reported message.

### 3.5 Contract diff (`lib/stream/control-plane-contract.ts`, after #3604)

```ts
// after TARGET_CHAT_REMINDERS / chatReminderFindings
/** Stream rejects an edit or delete of one's own message after these many seconds (code 142). */
export const TARGET_CHAT_MESSAGE_WINDOWS = {
  editSeconds: 900,
  deleteSeconds: 900,
} as const;

export interface ChatMessageWindowsLike {
  message_edit_window?: number;
  message_delete_window?: number;
}

/** Finding keys for the edit and delete windows on each chat type in use. */
export function chatMessageWindowFindings(
  configs: Record<string, ChatMessageWindowsLike | undefined>,
): string[] {
  const findings: string[] = [];
  for (const type of CHAT_TYPES_IN_USE) {
    const c = configs[type];
    if (c?.message_edit_window !== TARGET_CHAT_MESSAGE_WINDOWS.editSeconds)
      findings.push(`channel_type:${type}:message_edit_window`);
    if (c?.message_delete_window !== TARGET_CHAT_MESSAGE_WINDOWS.deleteSeconds)
      findings.push(`channel_type:${type}:message_delete_window`);
  }
  return findings;
}

 export const CHANNEL_MODERATOR_REVOKED_GRANTS = [
   "ban-channel-member",
   "update-channel",
   "update-channel-cooldown",
   "update-channel-frozen",
   "update-channel-members",
+  "update-message",
 ];
```

- `CHAT_TYPES_IN_USE` is declared at `:356`. Move the new block below it, or move it up, so it is defined before use.
- Update the doc comment at `:400-402`: "A channel moderator deletes messages; it edits only its own (through `user`)…".
- `matchesPermissionWithScope` also strips `update-message-owner` and `-any-team` from `channel_moderator`. That is fine: the `user` role still gives the owner grant.

### 3.6 Apply and drift

- **Apply.** Add step 8 to `scripts/stream/ensure.ts`: `ensureChatMessageWindows`, shaped like `ensureChatReminders` (`:173-212`).
  - Dry run by default. With `--apply`, it calls `updateChannelType(type, { message_edit_window, message_delete_window })` for each type in use, then re-reads and verifies.
  - The SDK type lacks the two fields. Build the payload as a named `const` of type `UpdateChannelTypeRequest & ChatMessageWindowsLike` and pass that variable. No `as` cast. Or bump `stream-chat` if a newer 9.x declares them.
  - Update the step list in the file header (`:5-11`).
- The grant change goes through the existing `ensure-chat-type-grants.ts` (`:34-75`), which already derives from `intendedChatTypeGrants`.
- **Drift.** In `lib/stream/control-plane-drift.ts`, widen `getChatTypeGrants` (`:59`, `:213-214`) into `getChatType`, which returns `{ grants, message_edit_window, message_delete_window }`. Add `...chatMessageWindowFindings(...)` to `findings` (`:167-178`). The new grant shows up through the existing `chatFindings`.
- **Docs.** In the same PR, update:
  - `docs/stream/02-setup-configuration.md`: the step list and the drift findings list.
  - `docs/stream/04-chat-implementation.md`: the user-facing rules.
  - `.claude/skills/stream/SKILL.md` §5: the contract summary.

### 3.7 UI (`components/chat/CustomMessage.tsx`)

- Read the windows from `channel.data.config`. Parse them with a small Zod schema (`z.object({ message_edit_window: z.number().int().nonnegative().optional(), message_delete_window: … })`), not a cast. 0 or missing means no limit.
- `canEdit = isMyMessage && (editWindow === 0 || now < created_at + editWindow)`. `canDelete` works the same way. Re-check every 30 seconds while the menu is open, or when it opens.
- After the window:
  - Hide the Edit and Delete items.
  - If your own message has no item left, show a single disabled item: "Messages can be changed for 15 minutes after sending". Use the real window, formatted.
- If a save or delete fails with Stream code 142:
  - Leave edit mode and restore the server text.
  - Toast "Too late to edit" (or "Too late to delete"): "Messages can be changed for 15 minutes after sending."
  - Do not retry.
- Delete dialog text: "Delete this message? The other person will see 'This message was deleted'. If it was reported, our support team can still read it." This is honest under DPDP notice rules. It is Q5.
- "Edited" label beside the time, as in 3.3.
- The `channel_moderator` UI does not change. Our UI never offered editing or deleting others' messages.

### 3.8 Drills after the owner approves the apply

Use throwaway users and a throwaway channel only. Clean up afterwards: hard-delete the channel, delete the users. Send no email.

1. Before the apply, run a dry run of `ensure.ts`. It shows exactly 4 window findings and 2 grant findings: `channel_moderator:update-message` on `messaging` and on `team`. That is the only scoped variant held there today. The owner approves that output.
2. Apply. Re-read both types: both windows are 900, and `channel_moderator` no longer holds `update-message`.
3. On `messaging`, create channel `drill-w29-<date>` with users `drill-w29-a` and `drill-w29-b` (role `user`). User A sends M1.
   - User A edits M1 at once: it succeeds, and `message_text_updated_at` is set.
   - User A deletes M2 at once: it succeeds, with `type: "deleted"`.
   - User A edits M1 after 16 minutes: HTTP 403, code 142.
   - User A deletes M1 after 16 minutes: HTTP 403, code 142.
4. On `team`, create a channel where user B is `channel_moderator`.
   - User B edits user A's message: 403.
   - User B deletes user A's message after 16 minutes: succeeds (exempt).
   - User B edits their own message after 16 minutes: 403, code 142.
5. As server admin, read the deleted M2 with `show_deleted_message: true`: the original text comes back.
6. Run the drift job's read path: zero findings.
7. Clean up.

## 4. Scope table (after the change, with the recommended answers)

| Who | Their own messages | Others' messages | Notes |
|---|---|---|---|
| Learner (DM, event chat) | Edit and delete for 15 minutes | Report only | |
| Host expert in a DM | Edit and delete for 15 minutes | Report only | Plain member in a DM |
| Host expert in an event chat or plan team chat (`channel_moderator`) | Edit for 15 minutes; delete any time | Delete (soft) any time; no edit | Q3 decides the delete exemption |
| Co-presenter or co-host collaborator (`CO_HOST`, `CO_INSTRUCTOR`, `MODERATOR`) | Same as host | Same as host | |
| Other collaborators | Edit and delete for 15 minutes | Report only | Plain member |
| Organisation operator in a team chat | As their role in that chat (host, collaborator or member) | As that role | Not in the chat otherwise |
| Staff | Not a chat member; reads transcripts through audited support routes, deleted text included | Removes content through `CONTENT_REMOVED` (soft delete, server, admin key, no window) | |
| Support user (`isSupportStreamUser`) | Posts from the server; no menu in the UI | n/a | Server admin calls are exempt from grants. The drill confirms it for windows |

## 5. Open questions for the owner

**Q1. Edit window** (P2, size XS)
- A: 15 minutes (WhatsApp, iMessage, Fiverr, Airbnb). **Recommended.** It is the standard for typo fixes, and short enough that a promise cannot be rewritten later.
- B: 1 hour (Upwork's lower figure).
- C: no limit (today).
- Example: on Monday at 10:00 a learner writes "I'll pay the remaining ₹2,000 after the session". By 10:15 the text is fixed for good.

**Q2. Delete window** (P2, size XS)
- A: 15 minutes, the same as edit (Fiverr). **Recommended.** One rule, and it covers "sent to the wrong chat".
- B: 1 hour (Upwork).
- C: 24 hours (Airbnb).
- D: about 60 hours (WhatsApp, which Indian users know).
- Staff can read deleted text whatever the window. The window only decides how long the **other person** can still see what was said.

**Q3. Do hosts get a longer window, or an exemption?** (P2, size XS)
- A: Same windows as everyone for their own messages, and they keep deleting others' messages (soft) to stop abuse. **Recommended.**
  - This removes the hosts' power to **edit** others' messages.
  - Stream gives no separate "own delete" window to a role that can delete any message. So a host can still delete their own message after 15 minutes in event and team chats. Staff still see it.
- B: Hosts lose deleting others' messages too; a learner reports, and staff remove it. Hosts are then fully bound by the windows. Live classes lose instant abuse removal.
- C: Leave hosts as they are today: they can edit and delete any message at any time.

**Q4. Edit history for staff** (P3, size S plus cost)
- A: Accept "Edited" plus the report snapshot, and no earlier versions. **Recommended for now.**
- B: Ask Stream to enable Message History (Enterprise; the price is not public). It gives every version.
- Example: if a learner edits within 15 minutes and nobody reported the first version, staff see only the final text with "Edited".

**Q5. Tell users in the delete dialog that support can still read deleted messages if reported?** (P3, size XS)
- A: Yes. **Recommended.** It is honest under the DPDP notice duty and discourages "delete the evidence".
- B: No; keep the current wording.

## 6. Size, tests first, and what needs the live app

- Size S: about 1 day. Contract, ensure step, drift, UI and transcript flag, docs. One PR after #3604.

Tests to write first (red):

1. `__tests__/stream/control-plane-contract.test.ts`
   - `chatMessageWindowFindings`: empty when both types are 900/900; keys for each missing or 0 or wrong value.
   - `intendedChatTypeGrants` strips `update-message` (and its scoped variants) from `channel_moderator`, keeps `delete-message`, and leaves `user`'s `update-message-owner`.
2. `__tests__/stream/control-plane-drift.test.ts`: a fake `getChatType` with `message_edit_window: 0` reports `channel_type:messaging:message_edit_window`. Matching values report nothing.
3. A new `__tests__/stream/ensure-chat-message-windows.test.ts`:
   - A dry run writes nothing.
   - `--apply` sends both fields per type and fails when the re-read differs.
4. `__tests__/chat/custom-message-edit-window.test.tsx` (fake timers):
   - Edit and Delete are shown at 14 minutes and hidden at 16.
   - The disabled hint shows the formatted window.
   - A window of 0 means always shown.
   - A 142 error restores the text and shows the toast with no retry.
   - "Edited" shows when `message_text_updated_at` is set.
5. A transcript test: `editedAt` is mapped from `message_text_updated_at`.
6. `__tests__/stream/ensure-chat-type-grants.test.ts`: the new revoked grant appears in the planned diff.

Cannot be verified without the live app (covered by the drills in 3.8):

- That Stream enforces the window on our plan and type, and returns code 142.
- That `channel_moderator` with `delete-message` is exempt from the delete window but bound by the edit window once `update-message` is gone.
- That server-side admin calls (support posts, `CONTENT_REMOVED`) are not bound by the window.
- That `message_text_updated_at` is set on a text edit and not on a reaction or pin.
- That clients pick up the new config on the next channel query.
