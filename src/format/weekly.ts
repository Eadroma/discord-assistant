import { escapeMarkdown } from './markdown.js';

/** Totaux de la semaine, déjà additionnés par `WeeklyReport`. */
export interface WeeklyTotals {
  /** Premier et dernier jour couverts (`YYYY-MM-DD`). */
  readonly from: string;
  readonly to: string;
  readonly commits: number;
  readonly mergedPrs: number;
  /** Dépôts les plus actifs (au plus 3), du plus actif au moins actif. */
  readonly topRepos: readonly { readonly repo: string; readonly commits: number }[];
  readonly contacts: number;
}

export const QUIET_WEEK = 'Semaine calme';

const DAY_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

/**
 * DM du bilan : une ligne par section non nulle (commits, PR fusionnées, dépôts les plus actifs,
 * contacts). Tout à zéro : une seule ligne, « Semaine calme ». Les noms de dépôts (venus de
 * GitHub, éventuellement privés : ce DM est privé) sont échappés.
 */
export function formatWeeklyReport(totals: WeeklyTotals): string {
  const lines: string[] = [];
  if (totals.commits > 0) lines.push(`- Commits : ${String(totals.commits)}`);
  if (totals.mergedPrs > 0) lines.push(`- PR fusionnées : ${String(totals.mergedPrs)}`);
  const repos = totals.topRepos.filter((r) => r.commits > 0);
  if (repos.length > 0) {
    const list = repos.map((r) => `${escapeMarkdown(r.repo)} (${String(r.commits)})`).join(', ');
    lines.push(`- Dépôts les plus actifs : ${list}`);
  }
  if (totals.contacts > 0) lines.push(`- Messages de contact : ${String(totals.contacts)}`);
  if (lines.length === 0) return QUIET_WEEK;
  return [`**Bilan de la semaine, ${range(totals.from, totals.to)}**`, ...lines].join('\n');
}

/** « du 20 au 26 décembre », ou « du 28 décembre au 3 janvier ». */
function range(from: string, to: string): string {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  const first = sameMonth ? String(start.getUTCDate()) : DAY_FORMAT.format(start);
  return `du ${first} au ${DAY_FORMAT.format(end)}`;
}
