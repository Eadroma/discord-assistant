import { escapeMarkdown } from './markdown.js';

/** Ce que la mise en forme lit d'un site. */
export interface SiteLabel {
  readonly name: string;
  readonly host: string;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** DM « en panne » : nom, hôte, heure du premier échec dans `timezone`. */
export function formatSiteDown(site: SiteLabel, since: Date, timezone: string): string {
  return `**Site en panne** : ${label(site)}\nPremier échec : ${formatWhen(since, timezone)}`;
}

/** DM « rétabli » : nom, hôte, durée de la panne depuis le premier échec. */
export function formatSiteRecovered(site: SiteLabel, downForMs: number): string {
  return `**Site rétabli** : ${label(site)}\nDurée de la panne : ${formatDuration(downForMs)}`;
}

/** DM « liste illisible » : `code` a passé `errorCode` ; `known` = sites de la dernière liste connue. */
export function formatListDown(outage: {
  readonly failures: number;
  readonly code: string;
  readonly since: Date;
  readonly timezone: string;
  readonly known: number;
}): string {
  return [
    `**Liste des sites illisible** : ${String(outage.failures)} contrôles de suite en échec (\`${outage.code}\`)`,
    `Premier échec : ${formatWhen(outage.since, outage.timezone)}`,
    outage.known > 0
      ? 'Les sites de la dernière liste connue restent surveillés.'
      : "Aucune liste connue : aucun site n'est surveillé.",
  ].join('\n');
}

/** DM « liste rétablie », avec la durée depuis le premier échec. */
export function formatListRecovered(downForMs: number): string {
  return `**Liste des sites rétablie**\nDurée de la coupure : ${formatDuration(downForMs)}`;
}

function formatWhen(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: timezone,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

/** Durée lisible : `moins d'une minute`, `12 min`, `1 h 05 min`, `2 j 3 h`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < MINUTE) return "moins d'une minute";
  const days = Math.floor(ms / DAY);
  const hours = Math.floor((ms % DAY) / HOUR);
  const minutes = Math.floor((ms % HOUR) / MINUTE);
  if (days > 0) return hours > 0 ? `${String(days)} j ${String(hours)} h` : `${String(days)} j`;
  if (hours > 0) return `${String(hours)} h ${String(minutes).padStart(2, '0')} min`;
  return `${String(minutes)} min`;
}

/**
 * `nom (hôte)`. Le nom vient du réseau : caractères de contrôle et bidi retirés, Markdown, mentions
 * et chevrons échappés, et `://` coupé
 * par une espace sans chasse pour qu'aucun lien ne soit créé. L'hôte (déjà contrôlé) est en code
 * inline, donc jamais un lien.
 */
function label(site: SiteLabel): string {
  return `${safeName(site.name)} (\`${site.host.replaceAll('`', '')}\`)`;
}

export function safeName(name: string): string {
  const plain = name
    .replace(/\p{Cc}+/gu, ' ')
    // Contrôles de direction (bidi) : ils pourraient retourner l'affichage du texte.
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim();
  return escapeMarkdown(plain).replace(/:\/\//g, ':\u200b//');
}
