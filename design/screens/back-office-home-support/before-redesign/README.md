# Before the redesign (December 2026)

Home was for admins: a Find box, one tile per queue that held work and a line of today's money. Staff landed on the Support inbox. The menu was grouped as Queues, Customers, Money, Growth and Platform, with Recordings, Newsletter, Video quality and Metrics as entries of their own.

Support was one page: an 18rem list on the left and the chosen case on the right, with its own address. The case had a header of buttons and selects, chat bubbles, and a right-hand column with every action's form open: decide, refund, request evidence, hold payout and the booking chat.

Kept here in `src/back-office.tsx.txt`, as a reference: the menu builder, the Home page, the inbox frame, the list, the case workspace, the conversation, its right-hand column and the resolution actions, each under a line naming its path. The inbox frame and case workspace import `support-layout.module.css`, kept as `src/support-layout.module.css.txt`; copy it back to `components/dashboard/backoffice/support/` with them. To try one, copy its part back to that path; to bring the whole page back, check out the feature's parent commit.
