# Landing page: pr-1903

> Folder named after the pull request until it is renamed to the model that generated this design.

A refined, strictly monochrome dark landing in the spirit of Linear and Vercel. One continuous black surface with hairline separators, Instrument Serif display headlines and short reveal motion. Sixteen sections become nine (audience paths, offerings, shared primitives).

From [#1903](https://github.com/Practitionist/familiarise_web/pull/1903), "Refined dark redesign of the landing page": branch `feat/landing-redesign` at `922b663e4`, built on dev `55ad19948` (2026-10-13). Names predate the expert and learner renames and the UUIDv7 cutover, so this code does not compile against today's dev.

Files under `src/` keep their repository paths and end in `.txt`, so the build, linter, type checker and knip skip them. A `.css.diff.txt` file holds only the PR's change to that stylesheet. Tests, API routes, data loaders and PDF code stayed on the branch.

| File                                                 | What it is                                            |
| ---------------------------------------------------- | ----------------------------------------------------- |
| `mockup.html`                                        | A self-contained static preview; open it in a browser |
| `src/app/global-error.tsx.txt`                       | changed by the PR, 52 lines                           |
| `src/app/layout.tsx.txt`                             | changed by the PR, 99 lines                           |
| `src/app/page.tsx.txt`                               | changed by the PR, 114 lines                          |
| `src/components/home/AudiencePathsSection.tsx.txt`   | new in the PR, 131 lines                              |
| `src/components/home/CategoriesSection.tsx.txt`      | changed by the PR, 71 lines                           |
| `src/components/home/FAQSection.tsx.txt`             | changed by the PR, 61 lines                           |
| `src/components/home/FeaturedExpertsSection.tsx.txt` | changed by the PR, 135 lines                          |
| `src/components/home/HeroSection.tsx.txt`            | changed by the PR, 262 lines                          |
| `src/components/home/HomeSectionSkeletons.tsx.txt`   | changed by the PR, 50 lines                           |
| `src/components/home/HowItWorksSection.tsx.txt`      | changed by the PR, 42 lines                           |
| `src/components/home/LandingHeroSkeleton.tsx.txt`    | changed by the PR, 28 lines                           |
| `src/components/home/LandingMotion.tsx.txt`          | new in the PR, 13 lines                               |
| `src/components/home/OfferingsSection.tsx.txt`       | new in the PR, 86 lines                               |
| `src/components/home/TestimonialsSection.tsx.txt`    | changed by the PR, 137 lines                          |
| `src/components/home/TrustedBySection.tsx.txt`       | changed by the PR, 29 lines                           |
| `src/components/home/data.ts.txt`                    | changed by the PR, 210 lines                          |
| `src/components/home/primitives.tsx.txt`             | new in the PR, 143 lines                              |
| `src/lib/fonts.ts.txt`                               | changed by the PR, 30 lines                           |
| `src/lib/motion.ts.txt`                              | changed by the PR, 108 lines                          |
| `src/tailwind.config.ts.txt`                         | changed by the PR, 185 lines                          |
