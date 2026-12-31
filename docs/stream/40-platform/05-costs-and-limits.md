---
title: Costs and limits
type: reference
audience: engineers choosing a room size, a quality setting or a Stream feature
status: live
last-reviewed: 2026-12-31
---

# Costs and limits

What Stream bills for, and which limits shaped the design. Prices are the vendor's public list prices in US dollars, read on the dates given; check [Stream's pricing page](https://getstream.io/pricing/) before relying on one. What Familiarise pays, which plan it is on and the budget: value kept in Notion (Familiarise / Finance and Pricing / Vendors & Spend).

## The billing units

| Product    | Billed by                                                                                           | So cost grows with               |
| ---------- | --------------------------------------------------------------------------------------------------- | -------------------------------- |
| Video      | participant-minutes, at the resolution each person receives                                         | people × minutes × quality       |
| Recording  | call-minutes, at the recording quality                                                              | minutes only, however many watch |
| Chat       | a monthly plan by monthly active users and connections                                              | users                            |
| R2 storage | $0.015 per GB a month, downloads free ([R2 pricing](https://developers.cloudflare.com/r2/pricing/)) | recordings kept                  |

A participant-minute counts every person; a call-minute counts the call once. Familiarise uses chat, video calls and recording. It does not use HLS, live streaming mode, transcription, noise cancellation, RTMP or feeds. Cloudflare Stream was rejected as the recording host because its storage costs about 20 times R2.

## How video is billed

Stream's [pricing guide](https://getstream.io/video/docs/api/pricing-guide/) charges the tier that matches the **combined** resolution of every video track a person receives at once (read 7 November 2026). The [pricing page's FAQ](https://getstream.io/video/pricing/) says instead the highest quality the person publishes or receives. The two differ only for someone publishing video, and nobody has checked an invoice to see which applies.

| Combined pixels received | Tier    | Per 1,000 participant-minutes (April 2026) |
| ------------------------ | ------- | ------------------------------------------ |
| audio only               | audio   | $0.30                                      |
| up to 308,000            | SD      | $0.75                                      |
| up to 921,600            | HD      | $1.50                                      |
| up to 2,073,600          | Full HD | $3.00                                      |
| up to 3,686,400          | 2K      | $6.00                                      |
| up to 8,847,360          | 4K      | $12.00                                     |

Three rules in the same guide matter:

1. A screen share is one more track and is received at the resolution it is sent; camera tracks are scaled to what the viewer can show.
2. Two HD tracks together are billed as Full HD.
3. A person whose camera and microphone are both off is metered as a livestream viewer, at about two thirds of the call rate.

So the shared screen decides the price, and a camera of up to 720p beside it changes nothing:

| What a person receives          | Tier    | Per 1,000 participant-minutes |
| ------------------------------- | ------- | ----------------------------- |
| one 480p camera                 | SD      | $0.75                         |
| one 720p camera                 | HD      | $1.50                         |
| 720p screen, camera up to 720p  | Full HD | $3.00                         |
| 1080p screen, camera up to 720p | 2K      | $6.00                         |
| 1440p screen, camera up to 720p | 4K      | $12.00                        |

This reading is inferred from Stream's text and has not been checked against an invoice. Each person can lower or raise the cameras they receive from the room's quality menu, never the shared screen.

## The 200 seat cap

A full 90 minute webinar of 200 attendees is 18,000 participant-minutes, about $27 at HD; a full 60 minute class is 12,000, about $18. With a 720p screen shared throughout, both double. Hosts and presenters add their own. Why the cap is 200: [rooms and calls](../20-video/01-rooms-and-calls.md#why-a-200-participant-cap-and-no-hls).

## Quality and money

A 1:1 room starts both people at 480p, so raising the platform's camera quality does not raise its received-video cost until someone raises their own setting. A webinar or class receives each camera at the size of its tile, up to the platform's camera quality, so there a sharper setting costs more at once wherever a tile is large enough to show it. Recording has no such cap ([settings](../20-video/01-rooms-and-calls.md#video-screen-share-and-recording-quality)).

| One 60 minute 1:1 session, no screen shared | Platform at 720p | Platform at 1080p |
| ------------------------------------------- | ---------------- | ----------------- |
| Received video, 120 participant-min         | $0.09            | $0.09             |
| Recording, 60 call-minutes                  | $0.36            | $0.72             |

If both viewers raise their setting, the video line becomes $0.18 at 720p or $0.36 at 1080p. The rate for recording is $6 per 1,000 call-minutes in HD and $12 in Full HD. Trials are never recorded and share no screen. Video calls have a $100 monthly credit before anything is billed.

### The estimate in the daily digest

`lib/stream/usage-estimator.ts` turns settled attendance into a range for the month so far, and the ops digest prints it as one line, labelled an estimate that no invoice has been checked against.

| Part       | Low end                                                                                 | High end                                                          |
| ---------- | --------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Video      | everyone receives one camera: 480p in a 1:1 or trial, the platform's quality in a group | the same with a screen shared throughout at the plan's resolution |
| Recordings | minutes of the recordings Stream made, at the platform's recording quality              | the same                                                          |

- A trial, and a plan that shares no screen, has the same low and high end. An extra session of a class counts as a class.
- It reads the stays that began in the window or up to 12 hours before it, the longest a call can last, and counts only the minutes inside. One stay counts for 4 hours at most.
- Today's quality settings price the whole month. A session counts once its attendance has settled, and Stream's $100 credit is not taken off.
- Several cameras on at once in a class can cost more than the low end says, and small tiles less. Compare with Stream's call statistics when the two matter.

## The free tier and its conditions

Stream's [Maker Account](https://getstream.io/maker-account/) waives the chat subscription while **all three** hold: at most 5 team members, under $100,000 of total funding raised, and under $10,000 of monthly revenue (read 23 April 2026). It caps chat at 2,000 monthly active users and 100 concurrent connections, and at the cap the service stops instead of billing overage. It must be applied for. Losing any condition means a paid chat plan, and Stream does not say how the change happens, so arrange it first. While on this tier, set an alert at 1,500 monthly active users in the Stream dashboard. Video stays pay-as-you-go.

## Limits the design works within

| Limit                                                      | Value                                                                    |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| people in a webinar or class                               | 200 seats; room cap is capacity plus 5                                   |
| people in a 1:1 call                                       | 6 sessions                                                               |
| batches to Stream                                          | 100 users or members a request, 10 requests at once                      |
| Stream's per-minute ceilings for chat                      | [lifecycle](../10-chat/02-channel-lifecycle.md#streams-ceilings)         |
| Stream's per-minute reads for video, seen in November 2026 | call and participant lists 1,000; session statistics and call reports 60 |
| deleting users                                             | 6 requests a minute, so the daily sync spaces them 10 seconds apart      |
| Stream's own recording copy                                | 14 days                                                                  |
| Stream's attendance detail                                 | 90 days                                                                  |

A `429` from Stream is a quota, not an outage, and does not open the circuit breaker ([server calls](01-clients-and-tokens.md#server-calls-and-stream-outages)).

## Where in code

- `lib/stream/list-prices.ts`, `usage-estimator.ts`, `incoming-video.ts`, `video-quality.ts`, `batch.ts`
- `lib/events/capacity.ts`, `lib/meetings/room-ready.ts`

## Deprecated & Superseded Approaches

- A single cost figure for group sessions at 720p, which left out shared screens and recordings.
- A separate livestream call type with HLS for small cohorts. Sessions run on `default` with muted, camera-off defaults.
- Recording retention tiers that kept files only at Stream. Every recording is copied to R2, so Stream's storage overage is never billed.
