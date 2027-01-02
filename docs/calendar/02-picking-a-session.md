---
type: reference
---

# Picking a session on the grid

What a cell says before you click it, which times the expert has already proposed elsewhere, and how many sessions a class still takes. The layout of the grid is in [Scheduling Grid UX Rules](./allocate-heatmap-ux.md).

## 1. The cell names the session it picks

| Moment                                   | What is shown                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Hover or focus on an open half-hour      | "Picks 11:00 am – 12:00 pm" in the title and the accessible name, and a dashed outline over that range |
| Hover, focus or click where nothing fits | "No room for a 1 hour session: 12:00 pm is marked “Closed”"                                            |
| The plan's limit would refuse the pick   | Neither; the click says which limit                                                                    |
| After a pick                             | The numbered pick in the tray, and the same range in the tray's live line                              |

The name, the outline and the click share `expandToSession` (`lib/scheduling/week-grid-model.ts`), so what is read, what is drawn and what is saved cannot differ. `pickNotes` in `UnifiedCalendar` holds the words for the shown week.

**Example:** a class starts at 11:00. A click on 10:30 places 10:00 to 11:00, because 10:30 to 11:30 would run into it. The cell reads "Open · Wed, 23 Dec, 10:30 am. Picks 10:00 am – 11:00 am".

### Why the cell names the range and not only its own half-hour

The cell used to say only "10:30 am, Open", so a pick that started at 10:00 looked like a mistake, and an expert agreeing a time with a learner confirmed another one.

## 2. Times proposed for a move

An expert who proposes a new time waits for the learner's answer. Until then the time is outlined on that expert's own grids.

```mermaid
flowchart LR
  A[Expert proposes Fri 10:00] --> B[RescheduleRequest, awaiting review]
  B --> C[Grid route: proposals]
  C --> D[Week grid: dotted outline and name]
  C --> E[Phone lists: a line under the time]
  C --> F[Outside the open hours: one line above]
  B -->|answered, withdrawn or lapsed| G[Change marker moves, outline goes]
```

- **Not held.** The cell stays Open and a click may take it. Holding it would take supply away from buyers.
- **Only for the expert and staff.** The grid asks with `proposals=1`; the route sends `proposals` only to the owning expert and platform staff, because each names a learner. Anyone else gets the grid without the key.
- **Only what can still be accepted.** `readProposedTimes` (`lib/booking/proposed-times.ts`) reads the expert's own proposals that await an answer and have not lapsed, in one joined statement however many there are.
- **The change marker.** A proposal writes no occurrence row, so the marker (`lib/scheduling/availabilityGridMarker.ts`) counts the proposed times in the window with their last write. The count drops when one lapses by the clock alone. The tag carries it only for a grid that shows proposals, so nobody else's poll is woken.
- **Outside the open hours.** The line above the calendar names it: "Proposed outside your open hours: Wed, 12 Jun · 6:00 am – 7:00 am to Charlotte. It isn't held."

## 3. How many sessions a class still takes

| The class                                       | The grid asks for                                                                            |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Some sessions missing                           | The missing ones; the scheduled ones stay                                                    |
| Whole, none given yet                           | All of them: a new plan                                                                      |
| Whole, at least one given                       | All but those given and those starting within 24 hours, which stay and cannot be picked over |
| Every session given or starting within 24 hours | Nothing; it says none can be planned again                                                   |

The allocator, the grid and the weekly pattern count by one function, `keptByReplan` (`lib/booking/kept-by-replan.ts`). **Example:** a class of 8 has 3 sessions given and one tonight. All three ask for 4.

The context row, the weekly pattern and the phone's form name the class's first and last session day, the picks that are not saved yet included.

## Deprecated & Superseded Approaches

- **A half-hour that named only itself.** The cell said "Open" and the pick started somewhere else, with "Doesn't fit here" and "Not enough consecutive slots" when nothing fitted.
- **A re-plan count of the ended sessions only.** The grid asked for one session more than the allocator took while another started within 24 hours, so the save was refused until that session ended.
