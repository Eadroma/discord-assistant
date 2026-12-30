import { COUNTER, type Counts } from '../services/DailyCounters.js';
import type { OpenPullRequests } from '../services/PullRequestClient.js';
import { EMPTY_AGENDA } from './agenda.js';
import { splitMessage } from './split.js';

/** En-têtes des rubriques, repris tels quels quand une source est indisponible. */
export const HEADER = {
  github: '🐙 **GitHub**',
  sites: '🌐 **Sites**',
  contacts: '📬 **Contacts**',
  agenda: '📅 **Agenda**',
} as const;

export function unavailable(header: string): string {
  return `${header} · Données indisponibles`;
}

export function formatOpenPrs({ pullRequests, truncated }: OpenPullRequests): string {
  const drafts = pullRequests.filter((pr) => pr.draft).length;
  return [
    `${HEADER.github} · PR ouvertes : ${truncated ? 'au moins ' : ''}${String(pullRequests.length)}`,
    truncated ? 'Résultats partiels' : `Brouillons : ${String(drafts)}`,
  ].join(' · ');
}

export function formatCounters(
  counts: Counts,
  sources: { sites: boolean; contacts: boolean },
): string {
  const lines: string[] = [];
  if (sources.sites) {
    const total = (prefix: string) =>
      Object.entries(counts).reduce(
        (sum, [key, value]) => (key.startsWith(prefix) ? sum + value : sum),
        0,
      );
    const checks = total(COUNTER.siteChecksPrefix);
    const up = total(COUNTER.siteUpPrefix);
    lines.push(
      `${HEADER.sites} · ` +
        (checks === 0
          ? 'Aucun contrôle enregistré'
          : `Contrôles réussis depuis minuit : ${String(up)}/${String(checks)}`),
    );
  }
  if (sources.contacts)
    lines.push(
      `${HEADER.contacts} · Reçus depuis minuit : ${String(counts[COUNTER.contacts] ?? 0)}`,
    );
  return lines.join('\n');
}

const NOTHING_LEFT = `${HEADER.agenda} · Aucun événement en cours ou à venir`;

/**
 * Agenda du briefing : `formatAgenda` (partagé avec le récap de 7 h 30) sous l'en-tête du
 * briefing, sans répéter la date du titre. Il vient en dernier, abrégé à 1500 caractères, pour
 * qu'une journée chargée ne masque pas les autres rubriques.
 */
export function briefingAgenda(agenda: string): string {
  if (agenda === EMPTY_AGENDA) return NOTHING_LEFT;
  const text = [HEADER.agenda, ...agenda.split('\n').slice(1)].join('\n');
  const [first, ...rest] = splitMessage(text, 1500);
  return rest.length ? `${first ?? ''}\n… Agenda abrégé` : text;
}

export function emptyAgenda(): string {
  return NOTHING_LEFT;
}
