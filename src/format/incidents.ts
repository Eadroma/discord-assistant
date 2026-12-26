import type { StatusIncident, StatusService } from '../services/StatusPageClient.js';
import { escapeMarkdown } from './markdown.js';

export const SERVICE_LABELS: Readonly<Record<StatusService, string>> = {
  github: 'GitHub',
  discord: 'Discord',
  vercel: 'Vercel',
};

const MAX_TITLE = 200;

/** DM d'ouverture : service, titre de l'incident (échappé) et lien. */
export function formatIncidentOpened(service: StatusService, incident: StatusIncident): string {
  return `**Incident ${SERVICE_LABELS[service]}** : ${safeTitle(incident.name)}\n<${incident.shortlink}>`;
}

/** DM de résolution ; `title` est absent si l'incident a été signalé avant un redémarrage. */
export function formatIncidentResolved(
  service: StatusService,
  link: string,
  title: string | undefined,
): string {
  const what = title === undefined ? '' : ` : ${safeTitle(title)}`;
  return `**Incident ${SERVICE_LABELS[service]} résolu**${what}\n<${link}>`;
}

/**
 * Titre venu d'une page de statut, rendu inerte : une seule ligne, tronqué, mise en forme et mentions
 * échappées (`escapeMarkdown`), et `://` coupé par une espace sans chasse (U+200B) pour qu'aucune
 * URL du titre ne devienne un lien cliquable (comme `format/sites.ts` de la PR #43 ; pas de fichier
 * commun tant qu'elle n'est pas fusionnée).
 */
export function safeTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  const short = line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE - 1)}…` : line;
  return escapeMarkdown(short).replaceAll('://', ':\u200b//');
}
