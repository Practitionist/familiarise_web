# Picking a session on the grid

What a cell says before you click it, and what survives when you change views.

| Moment                                   | What is shown                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Hover or focus on an open half hour      | "Picks 11:00 am – 12:00 pm" in the tooltip and accessible name (`pickNotes`), and a dashed outline over that range |
| Hover, focus or click where nothing fits | "No room for a 1 hour session. 12:00 pm: Closed" (`noRoomForSession`)                                              |
| After a pick                             | The tray's live line reads the range out                                                                           |

## Decisions

### Why the cell names the range and not only its own half hour

A click on 11:30 can place a session from 11:00, because the time after it is taken. The cell used to say only "11:30 am, Open", so the pick looked like a mistake. The range comes from the same `expandToSession` call as the pick, so what is read, what is drawn and what is saved cannot differ.

### Why the pattern and the calendar both stay mounted

On a class's "Set times" page the weekly pattern and the calendar (or the phone's picker) are two views of one job. Each is mounted when it is first opened and is then only hidden, so going back finds the same rows, start date, week and picks. The two do not copy into each other: a pattern plans the whole class and the calendar adds single sessions, so turning one into the other would change what Save does.

## Deprecated & Superseded Approaches

- **A half hour that named only itself.** The cell said "Open" and the pick then started somewhere else, with "Doesn't fit here" when nothing fitted.
- **One view of "Set times" at a time.** Switching threw away the pattern's rows, the calendar's week and the phone's picks.
