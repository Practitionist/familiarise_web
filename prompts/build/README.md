# prompts/build/: subsystem productionization prompts

Each file is a copy-paste prompt for a fresh agent session. The prompt has the agent research one subsystem end to end:
1. inventory it from the code
2. verify, falsify and improve the existing issues, decisions and docs
3. benchmark it against industry practice
4. put every design and product decision to the owner as a multiple-choice question, with a recommended option
5. produce HLD, LLD, FR/NFR, state and sequence diagrams, a failure-mode table, a concurrency matrix and a phased plan

The prompts deliberately name no issue numbers, pull requests, measurements or past findings. The agent has to discover the current state itself.

| File | Subsystem |
| --- | --- |
| [platform-operations/productionize.md](platform-operations/productionize.md) | Infrastructure, background jobs and scheduling, maintenance mode, observability, platform operations, inbound and outbound webhooks, environments, CI/CD, data lifecycle and the cross-cutting concerns |
| [communication/productionize.md](communication/productionize.md) | Communication end to end: Stream Chat and Video, support (including feedback and reviews), and notifications (in-app, Novu, email, sending domains and DNS, newsletter) |

Rules shared by both prompts:
- **Read-only by default.** No writes to shared databases, vendor dashboards, DNS or deploy settings without the owner's approval in the session.
- **At most two subagents at once**, each with a narrow, non-overlapping brief.
- **Every fact is labelled** MEASURED, CODE, DOC, WEB, ESTIMATE or UNVERIFIED.
- **Outputs go to the session's artifact directory**, not into the repository, unless the owner asks for a docs pull request.
