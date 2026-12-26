import { escapeMarkdown } from './markdown.js';

export const NO_AGENT_PRS = "Aucune PR d'agent cette semaine.";

/** Chiffres de la semaine pour un dépôt ou pour l'ensemble. */
export interface AgentStats {
  readonly merged: number;
  readonly closedUnmerged: number;
  /**
   * PR avec au moins un commit poussé après leur ouverture, hors commits de fusion. Chiffre
   * indicatif : un rebase le surestime.
   */
  readonly rewritten: number;
  /** PR dont les commits ont pu être lus (les autres ne comptent pas dans `rewritten`). */
  readonly measured: number;
}

export interface AgentsReport {
  /** Lundi de la semaine couverte, `AAAA-MM-JJ` dans le fuseau. */
  readonly weekStart: string;
  readonly total: AgentStats;
  /** Médiane ouverture → fusion, en millisecondes ; `undefined` sans PR fusionnée. */
  readonly medianMergeMs: number | undefined;
  /** Par dépôt, du plus actif au moins actif. */
  readonly byRepo: readonly (AgentStats & { readonly repo: string })[];
  /** La recherche d'au moins un jour était incomplète : chiffres minorés. */
  readonly truncated: boolean;
}

/** Médiane d'une liste de nombres ; `undefined` si elle est vide. */
export function median(values: readonly number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/** Durée lisible : « 45 min », « 3 h 20 », « 2 j 4 h ». */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest === 0
      ? `${String(hours)} h`
      : `${String(hours)} h ${String(rest).padStart(2, '0')}`;
  }
  const days = Math.floor(hours / 24);
  const rest = hours % 24;
  return rest === 0 ? `${String(days)} j` : `${String(days)} j ${String(rest)} h`;
}

/** Texte du DM hebdomadaire. Ne contient que des chiffres et des noms de dépôts (échappés). */
export function formatAgentsReport(report: AgentsReport): string {
  const title = `**PR des agents, semaine du ${report.weekStart}**`;
  const { total } = report;
  if (total.merged + total.closedUnmerged === 0) {
    const note = report.truncated ? '\n_Recherche GitHub incomplète : chiffres minorés._' : '';
    return `${title}\n${NO_AGENT_PRS}${note}`;
  }
  const lines = [
    title,
    `- Fusionnées : ${String(total.merged)}`,
    `- Fermées sans fusion : ${String(total.closedUnmerged)}`,
    `- Corrigées après ouverture (indicatif) : ${String(total.rewritten)} sur ${String(total.measured)} mesurées`,
  ];
  if (report.medianMergeMs !== undefined) {
    lines.push(`- Délai médian ouverture → fusion : ${formatDuration(report.medianMergeMs)}`);
  }
  lines.push('', '**Par dépôt**');
  for (const repo of report.byRepo) {
    lines.push(
      `- ${escapeMarkdown(repo.repo)} : ${String(repo.merged)} fusionnée(s), ${String(repo.closedUnmerged)} fermée(s), ${String(repo.rewritten)} corrigée(s)`,
    );
  }
  if (report.truncated) lines.push('', '_Recherche GitHub incomplète : chiffres minorés._');
  return lines.join('\n');
}
