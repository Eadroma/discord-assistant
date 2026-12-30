import { COUNTER, type Counts } from '../services/DailyCounters.js';
import type { OpenPullRequests } from '../services/PullRequestClient.js';
import { splitMessage } from './split.js';

export function formatOpenPrs({ pullRequests, truncated }: OpenPullRequests): string {
  const drafts = pullRequests.filter((pr) => pr.draft).length;
  return [
    `🐙 **GitHub** · PR ouvertes : ${truncated ? 'au moins ' : ''}${String(pullRequests.length)}`,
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
      '🌐 **Sites** · ' +
        (checks === 0
          ? 'Aucun contrôle enregistré'
          : `Contrôles réussis depuis minuit : ${String(up)}/${String(checks)}`),
    );
  }
  if (sources.contacts)
    lines.push(`📬 **Contacts reçus depuis minuit** · ${String(counts[COUNTER.contacts] ?? 0)}`);
  return lines.join('\n');
}

// L'agenda vient en dernier pour qu'une journée chargée ne masque pas les autres rubriques.
export function compactAgenda(text: string): string {
  const [first, ...rest] = splitMessage(text, 1500);
  return rest.length ? `${first ?? ''}\n… Agenda abrégé` : text;
}
