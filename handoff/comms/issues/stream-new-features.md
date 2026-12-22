## Stream: new features worth a look (research from vendor emails, Jul-Dec 2026)

Stream's monthly product emails (Oct, Nov, Dec 2026) announce several features that fit our chat and webinar plans, and our own rate-limit alerts show the new reconciler must stay under Stream's 300 calls per minute per endpoint on the current plan.
Nothing here is a breaking change or deadline; priorities are suggestions until the owner picks what to adopt (asked on 18 December; this issue is updated with the answer). Feature claims come from Stream's emails; items marked "email only" were not confirmed in public docs.

### Owner's triage (18 December 2026)

| Decision | Item | Priority and size | Where it goes |
|---|---|---|---|
| Adopt | Edit and delete time window on chat messages | P2, S | a small Stream settings PR after the chat-channel PR (#3604) merges; needs an approved Stream apply |
| Adopt | Upgrade the web video SDK for the browser fixes | P2, S to M | with the video access work (viewer call role) |
| Decide at the end of this effort | Call quality score for support | P3, M | the owner asked to be reminded |
| Not now | Translation, two-way blocking, active member count, "delete a user, keep their conversations", retention by channel type | P3 | stay listed below; no work planned |
| Not planned | HLS, the `livestream` call type, Dynascale work | n/a | video stays interactive WebRTC through Stream's SFU, 200 seats (ADR-07, confirmed by the owner) |
| Already in hand | Staying under 300 calls a minute per endpoint, and treating 429 as retry-later | P1 | #3604 |
| Parked | Everything under "Moderation and safety" | P2 to P3 | #3546 |

### Chat

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Edit and delete time windows | Server-enforced limit on how long after sending a user can edit or delete their own message | Stops a seller or learner rewriting or removing a message after a dispute or refund claim | Channel type or app setting (email only; plan not stated) | P2 | Email "December at Stream", Dec 2026; changelog https://getstream.io/changelog/ |
| Retention by channel type | Each channel type gets its own retention window, so short-lived chats can expire sooner | Event chats and team chats could expire on their own, which may replace some of our `ChatChannel` cleanup in the reconciler. Docs show it applies to inactive channels; message cleanup stays app-wide. The owner chose one 180-day rule owned by our own job and no Stream retention policy (16 December), so this is a second look, not a plan | Retention policy API; Node SDK v0.9.0+ and Go 8.1.0+ per docs | P2 | Email "November at Stream", Nov 2026; https://getstream.io/chat/docs/node/data-retention-policy/ |
| Delete a user, keep their conversations | Opt-in flag on hard delete leaves the user's channels in place for everyone else | Erasure requests: we can erase an expert or learner without destroying the other side's chat history | Flag on the delete-users call (email only) | P2 | Email "October at Stream", Oct 2026 |
| Active member count in Query Channels | Member count that leaves out deactivated and deleted users | Correct "members" numbers on event and team chats after erasure | Query Channels option (email only) | P3 | Email "October at Stream", Oct 2026 |
| Two-way blocking | Opt-in app setting: when two users block each other in a 1:1 channel, neither gets the other's messages, pushes or unread counts | Learner or expert blocks the other in a direct-message chat | App setting (email only) | P3 | Email "November at Stream", Nov 2026 |
| Quiet hours for push | Users set a recurring do-not-disturb window; chat push inside it is skipped | Only if we use Stream push; we send through Novu, so skip unless we move chat push to Stream | Stream push providers; all SDKs | P3 | Email "November at Stream", Nov 2026 |
| Translation by member language | Auto-translation targets the most common languages among a channel's members; now on every plan with 333,333 free characters a month | Learners and experts in different Indian languages in one event chat | Translation enabled per app or channel type | P3 | Email "December at Stream", Dec 2026 |
| Pub/Sub event delivery | Events delivered to a Google Cloud Pub/Sub topic alongside webhooks, SQS and SNS | Not needed now; webhooks already feed the reconciler | On request from Stream | P3 | Email "October at Stream", Oct 2026 |

### Video and recording

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Adaptive HLS fallback | Viewers beyond the WebRTC audience size you set move to HLS automatically | Not at launch. Our recorded decision is interactive WebRTC on the `default` call type with a 200-seat cap and no HLS (`docs/stream/18-architecture-decision-records.md`, ADR-07; `MAX_GROUP_SESSION_PARTICIPANTS = 200`; the `livestream` call type is locked as unused). Stream's SFU carries far more than 200 on WebRTC (its own benchmark: 100,000), HLS viewers are 5 to 30 seconds behind, cannot use camera, microphone or Q&A, play on the web only, and the HLS add-on nearly doubles the livestream bill. Revisit only if a webinar must seat thousands of view-only people | `livestream` call type, HLS add-on | Not planned | Email "December at Stream", Dec 2026; https://getstream.io/video/docs/javascript/guides/hls-playback/ ; https://getstream.io/video/docs/api/architecture-and-benchmark/ |
| 500,000-viewer livestream benchmark | Published result of one livestream with media and chat | Evidence that webinar scale is not a limit for us | None | P3 | Email "December at Stream", Dec 2026 |
| Call quality score (0-100, A-F) with reasons | Every call gets a score in the dashboard and API, with what lowered it (reconnects, failed joins) | Support can answer "my class froze" from one call id; could feed refund decisions for missed sessions | Call stats API (email only) | P2 | Email "December at Stream", Dec 2026 |
| `audio_call` type, ringing and single-use calls on any call type | Phone-style ringing and one-time calls | 1:1 consultations that start by ringing the expert or learner | New SDK versions; web SDK 1.44.1 for audio recovery | P3 | Email "October at Stream", Oct 2026 |
| End-to-end encryption on every Video SDK | Call media encrypted end to end | Privacy-sensitive consultations. Check first: E2EE very likely conflicts with server-side recording and transcription, which we rely on | Per-call setting (email only) | P3 | Email "October at Stream", Oct 2026 |
| Web SDK fixes (screen share 30 fps at 1080p, permission change without reload, speaker failover) | Fewer support cases on browser calls | All web calls | Upgrade the React SDK | P2 | Email "November at Stream", Nov 2026 |
| Agent skills that review a call integration | Coding-agent skills that check a livestream, React or two-person call integration against Stream's best practices | One-off review before launch | None | P3 | Email "November at Stream", Nov 2026 |

### Moderation and safety (parked with #3546)

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| New AI moderation models (Whale for context, Mammoth and Elephant for speed), chosen per policy in the dashboard | Whale caught 95% of seller contact details on a marketplace's listings in Stream's test; no code change to switch | Off-platform contact sharing between experts and learners, our main marketplace leakage risk | Stream AI Moderation, a paid add-on (email does not give a price) | P2 | Email "December at Stream", Dec 2026 |
| Text moderation benchmark (about 35 ms p50 on the send path) | Shows text checks are fast enough to run on every message | Removes the latency worry when #3546 is picked up | AI Moderation | P3 | Email "October at Stream", Oct 2026 |
| Reviewer protection (blur or grayscale sensitive images, audit-logged reveals) | Protects whoever reviews flagged media | Support staff reviewing reports | Moderation dashboard | P3 | Email "October at Stream", Oct 2026 |
| Quarterly Harm Trends report | Scam, fraud and off-platform attempts up sharply, marketplaces 59% of detections | Background reading for #3546 | None | P3 | Email "November at Stream", Nov 2026 |

### Platform (regions, webhooks, pricing, limits, deprecations)

| Feature | What it does | Where it would help in this app | Needs | Priority | Source |
|---|---|---|---|---|---|
| Rate-limit alerts on our own app | Four alerts (Aug 19-23, 2026) said the app made more than 300 `UpdateChannelPartial` calls in one minute and further calls got HTTP 429; one in July for 300 `UpdateUsers`; one in Aug for 6 `DeleteUsers` on a test app | The new reconciler and any bulk channel update must batch and pace to stay under 300 per minute per call type on this plan, and treat 429 as retry-later | Pacing in the job, or a larger plan | P1 | Stream rate-limit alert emails, Jul-Aug 2026 |
| Subprocessor change: Google LLC added | Stream added a subprocessor | Privacy notice and DPDP records may need the vendor list updated; also relevant to the Mumbai production app | None | P2 | Email "Subprocessor list update", Jul 2026 |
| Stream Agents (text and voice agents) | New product for chat and voice agents with free credits | No current need; possible later for an AI assistant | Separate product | P3 | Email "December at Stream", Dec 2026 |
| Feeds v3 and For You ranking | Activity feeds, ranking, trending, scheduled posts | We do not use Stream Feeds | Not applicable | P3 | Emails Oct-Dec 2026 |

### Deprecations and deadlines we must act on

None announced in the emails read. The Stream Feeds v2 to v3 migration wizard (Oct 2026) does not affect us because we do not use Feeds. Re-check the weekly changelog before the production cutover.

### Not useful for us, and why

- HLS, the `livestream` call type and RTMP out: we run interactive WebRTC through Stream's SFU with a 200-seat cap (ADR-07). Dynascale is not something to build: Stream's SDK already lowers each viewer's received resolution automatically.
- Stream Feeds changes (diversify mode, data export, A/B tests, scheduled posts, migration wizard): we do not use Feeds.
- Stream Agents: separate product, no planned use.
- Voice-message transcription ($0.009 per minute) and scheduled messages UI: we have no voice notes or scheduled chat messages planned.
- Quiet hours for push: push goes through Novu, not Stream.
- Pub/Sub delivery: webhooks already cover our events.
- Billing, login and test-app alerts: no product content.

Part of #3583. Chat safety rows belong with #3546; the rate-limit row is input for the chat reconciler in #3604.

---
_Generated by [Claude Code](https://claude.ai/code)_
