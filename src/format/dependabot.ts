import type { DependabotAlert, DependabotSeverity } from '../services/DependabotClient.js';
import { escapeMarkdown } from './markdown.js';

const SEVERITY_ORDER: Readonly<Record<DependabotSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  unknown: 4,
};

const SEVERITY_LABEL: Readonly<Record<DependabotSeverity, string>> = {
  critical: 'Critique',
  high: 'Haute',
  medium: 'Moyenne',
  low: 'Basse',
  unknown: 'Inconnue',
};

const MAX_TEXT = 150;
const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Alertes de la plus grave à la moins grave, puis par dépôt et numéro (copie). */
export function sortAlerts(alerts: readonly DependabotAlert[]): DependabotAlert[] {
  return [...alerts].sort(
    (a, b) =>
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      a.repo.localeCompare(b.repo) ||
      a.number - b.number,
  );
}

/** DM court quand les alertes n'ont pas pu être lues : seulement le code. */
export function formatDependabotUnavailable(code: string): string {
  return `Alertes Dependabot indisponibles (${code})`;
}

/**
 * DM des nouvelles alertes, triées par gravité. Tout texte venu de GitHub (dépôt, paquet, résumé)
 * est échappé ; le lien, validé par le client, est mis entre chevrons (pas d'aperçu).
 * Peut dépasser 2000 caractères : l'OwnerMessenger découpe.
 */
export function formatDependabotAlerts(alerts: readonly DependabotAlert[]): string {
  const lines = sortAlerts(alerts).map((alert) => {
    const summary = alert.summary === undefined ? '' : ` : ${text(alert.summary)}`;
    return (
      `- **${SEVERITY_LABEL[alert.severity]}** · ${text(alert.repo)} \\#${String(alert.number)}` +
      ` · ${text(alert.package)}${summary} <${alert.url}>`
    );
  });
  return [`**Nouvelles alertes Dependabot (${String(alerts.length)})**`, ...lines].join('\n');
}

/** Une ligne, tronquée, échappée, sans lien cliquable. */
function text(value: string): string {
  const line = value.replace(/\s+/g, ' ').trim();
  // Par graphème : un emoji ou un caractère composé n'est jamais coupé.
  const parts = Array.from(graphemes.segment(line), (g) => g.segment);
  const short = parts.length > MAX_TEXT ? `${parts.slice(0, MAX_TEXT - 1).join('')}…` : line;
  // `://` coupé par une espace sans chasse : Discord ne crée aucun lien à partir d'un résumé.
  return escapeMarkdown(short).replace(/:\/\//g, ':\u200b//');
}
