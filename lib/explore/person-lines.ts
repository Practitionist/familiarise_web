/** One-line facts about a person, shared by server and client components. */

export function jobLine(job: {
  title: string;
  company: string;
  isCurrent: boolean;
}): string {
  const line = `${job.title}, ${job.company}`;
  return job.isCurrent ? line : `Formerly ${line}`;
}

export function sessionLength(hours: number): string {
  const minutes = Math.round(hours * 60);
  if (minutes < 60 || minutes % 60 !== 0) return `${minutes} min`;
  return minutes === 60 ? "1 hour" : `${minutes / 60} hours`;
}
