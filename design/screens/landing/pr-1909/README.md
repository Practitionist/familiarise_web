# Landing page: pr-1909

> Folder named after the pull request until it is renamed to the model that generated this design.

A nine-section landing in the dark-hero, neutral editorial system, wrapped in `MotionConfig reducedMotion="user"`, with interactive hero controls.

From [#1909](https://github.com/Practitionist/familiarise_web/pull/1909), "Modernize public pages, global chrome, side panels, dialogs, and guided booking flows": branch `fix/public-pages-modern-ui` at `54b083ac6`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                  | What it is                   |
| ----------------------------------------------------- | ---------------------------- |
| `src/app/page.tsx.txt`                                | changed by the PR, 127 lines |
| `src/components/home/BecomeExpertSection.tsx.txt`     | changed by the PR, 77 lines  |
| `src/components/home/CategoriesSection.tsx.txt`       | changed by the PR, 123 lines |
| `src/components/home/EnterpriseSection.tsx.txt`       | changed by the PR, 100 lines |
| `src/components/home/FAQSection.tsx.txt`              | changed by the PR, 84 lines  |
| `src/components/home/FeaturedExpertsSection.tsx.txt`  | changed by the PR, 181 lines |
| `src/components/home/FeaturesSection.tsx.txt`         | changed by the PR, 159 lines |
| `src/components/home/HeroInteractiveControls.tsx.txt` | new in the PR, 267 lines     |
| `src/components/home/HeroSection.tsx.txt`             | changed by the PR, 81 lines  |
| `src/components/home/HomeSectionSkeletons.tsx.txt`    | changed by the PR, 68 lines  |
| `src/components/home/HowItWorksSection.tsx.txt`       | changed by the PR, 75 lines  |
| `src/components/home/LandingHeroSkeleton.tsx.txt`     | changed by the PR, 41 lines  |
| `src/components/home/LandingMotionProvider.tsx.txt`   | new in the PR, 10 lines      |
| `src/components/home/TestimonialsSection.tsx.txt`     | changed by the PR, 218 lines |
| `src/components/home/TrustedBySection.tsx.txt`        | changed by the PR, 36 lines  |
| `src/components/home/data.ts.txt`                     | changed by the PR, 428 lines |
