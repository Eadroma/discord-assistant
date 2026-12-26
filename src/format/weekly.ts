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
  /** Nouvelles étoiles reçues sur la semaine. */
  readonly stars: number;
  /** Vérifications et succès de la semaine, par id de site (absent : aucune ligne). */
  readonly sites?: readonly { readonly id: string; readonly checks: number; readonly up: number }[];
}

export const QUIET_WEEK = 'Semaine calme';

const DAY_FORMAT = new Intl.DateTimeFormat('fr-FR', {
  day: 'numeric',
  month: 'long',
  timeZone: 'UTC',
});

/**
 * DM du bilan : une ligne par section non nulle (commits, PR fusionnées, dépôts les plus actifs,
 * contacts, étoiles), puis la section « Sites » (disponibilité de chaque site vérifié). Tout à zéro : une seule ligne, « Semaine calme ». Les noms de dépôts (venus de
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
  if (totals.stars > 0) {
    const label = totals.stars === 1 ? 'nouvelle étoile' : 'nouvelles étoiles';
    lines.push(`- Étoiles : ${String(totals.stars)} ${label}`);
  }
  const sites = (totals.sites ?? []).filter((s) => s.checks > 0);
  if (sites.length > 0) {
    lines.push('- Sites :');
    for (const site of sites) {
      lines.push(`  - ${escapeMarkdown(site.id)} : ${availability(site.up, site.checks)} %`);
    }
  }
  if (lines.length === 0) return QUIET_WEEK;
  return [`**Bilan de la semaine, ${range(totals.from, totals.to)}**`, ...lines].join('\n');
}

/**
 * Succès / vérifications en %, arrondi à l'inférieur à une décimale, avec une virgule : 99,96 →
 * « 99,9 », et « 100,0 » seulement sans aucun échec. Même calcul que `/api/history` du site
 * (`Math.floor(ok * 1000 / checks) / 10`), en dixièmes entiers : aucune erreur de flottant ne peut
 * faire passer 99,4 à 99,3. Succès borné à [0, vérifications].
 */
function availability(up: number, checks: number): string {
  const ok = Math.min(Math.max(up, 0), checks);
  const tenths = Math.floor((ok * 1000) / checks);
  return `${String(Math.floor(tenths / 10))},${String(tenths % 10)}`;
}

/** « du 20 au 26 décembre », ou « du 28 décembre au 3 janvier ». */
function range(from: string, to: string): string {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const sameMonth = start.getUTCMonth() === end.getUTCMonth();
  const first = sameMonth ? String(start.getUTCDate()) : DAY_FORMAT.format(start);
  return `du ${first} au ${DAY_FORMAT.format(end)}`;
}
