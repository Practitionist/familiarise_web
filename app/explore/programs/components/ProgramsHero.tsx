import {
  GraduationCap,
  Sparkles,
  Users,
  Video,
  type LucideIcon,
} from "lucide-react";

import type { IPublicStat, ProgramStatKey } from "@/lib/data/public-stats";

const PROGRAM_STAT_ICONS: Record<ProgramStatKey, LucideIcon> = {
  classes: GraduationCap,
  webinars: Video,
  learners: Users,
};

/** A Server Component, so the headline is in the cached HTML and paints before any JavaScript runs. */
export function ProgramsHero({
  stats,
}: Readonly<{ stats: IPublicStat<ProgramStatKey>[] }>) {
  return (
    <section className="relative pt-32 pb-20 bg-zinc-950 overflow-hidden">
      <div className="absolute inset-0">
        <div className="absolute top-1/4 left-1/4 w-[600px] h-[600px] bg-[radial-gradient(circle,rgba(39,39,42,0.45)_0%,transparent_70%)]" />
        <div className="absolute bottom-1/4 right-1/4 w-[500px] h-[500px] bg-[radial-gradient(circle,rgba(63,63,70,0.35)_0%,transparent_70%)]" />
      </div>
      <div className="absolute inset-0 grid-pattern opacity-20" />

      <div className="max-w-[1600px] mx-auto px-4 md:px-8 lg:px-12 relative z-10">
        <div className="max-w-4xl mx-auto text-center">
          <div className="inline-flex items-center gap-2 px-4 py-2 bg-zinc-800/50 backdrop-blur-sm border border-zinc-700/50 rounded-full mb-8">
            <Sparkles className="w-4 h-4 text-white" />
            <span className="text-sm font-medium text-zinc-300">
              Learn from the Best
            </span>
          </div>

          <h1 className="text-4xl md:text-5xl lg:text-6xl font-bold text-white mb-6">
            Classes & <span className="silver-text">Webinars</span>
          </h1>

          <p className="text-lg md:text-xl text-zinc-400 mb-12 max-w-2xl mx-auto">
            Expand your knowledge with expert-led classes and live webinars.
            Learn at your own pace or join interactive sessions.
          </p>

          {stats.length > 0 ? (
            <div className="flex flex-wrap justify-center gap-8 md:gap-16">
              {stats.map((stat) => {
                const Icon = PROGRAM_STAT_ICONS[stat.key];
                return (
                  <div key={stat.key} className="text-center">
                    <div className="w-12 h-12 mx-auto mb-3 rounded-xl bg-zinc-800/50 border border-zinc-700/50 flex items-center justify-center">
                      <Icon className="w-6 h-6 text-white" />
                    </div>
                    <div className="text-2xl md:text-3xl font-bold text-white">
                      {stat.display}
                    </div>
                    <div className="text-sm text-zinc-500">{stat.label}</div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="text-sm text-zinc-500">
              Check back for new classes and webinars.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}
