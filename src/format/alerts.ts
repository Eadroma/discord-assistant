import { escapeMarkdown } from './markdown.js';

/** Longueur maximale d'un texte écrit par l'auteur d'un commit ou d'une PR, en graphèmes. */
export const MAX_LINE = 120;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export interface CiFailureAlert {
  /** `propriétaire/nom`, déjà validé. */
  readonly repo: string;
  readonly runId: number;
  /** SHA complet (40 caractères hexadécimaux), déjà validé. */
  readonly sha: string;
  /** Message du commit (écrit par son auteur). */
  readonly message: string;
  /** Nom du workflow (écrit dans le dépôt). */
  readonly workflow: string;
}

export interface PrGreenAlert {
  readonly repo: string;
  readonly number: number;
  /** Titre de la PR (écrit par son auteur). */
  readonly title: string;
}

/**
 * Alerte « CI en échec sur main » : dépôt, workflow, commit (7 caractères et première ligne non vide) et
 * lien du run. Le lien est construit à partir du dépôt et de l'id validés, jamais lu de l'API.
 */
export function formatCiFailure(alert: CiFailureAlert): string {
  // Première ligne non vide : un message peut commencer par une ligne blanche.
  const firstLine = alert.message.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  return [
    `**CI en échec sur \`main\`** · \`${alert.repo}\``,
    `Workflow : ${safeLine(alert.workflow)}`,
    `Commit \`${alert.sha.slice(0, 7)}\` : ${safeLine(firstLine)}`,
    `<https://github.com/${alert.repo}/actions/runs/${String(alert.runId)}>`,
  ].join('\n');
}

/** Libellé de l'alerte de PR, décidé par le Product Owner : il décrit les deux conditions vérifiées. */
export const PR_GREEN_LABEL = 'CI verte · aucun changement demandé sur GitHub';

/** Alerte de PR : CI verte et aucun changement demandé sur GitHub. */
export function formatPrGreen(alert: PrGreenAlert): string {
  return [
    `**${PR_GREEN_LABEL}** · \`${alert.repo}\` #${String(alert.number)}`,
    safeLine(alert.title),
    `<https://github.com/${alert.repo}/pull/${String(alert.number)}>`,
  ].join('\n');
}

/**
 * Texte écrit par un tiers, sur une seule ligne : caractères de contrôle et de direction (bidi)
 * retirés, espaces regroupés, coupé à {@link MAX_LINE} graphèmes, Markdown, mentions et chevrons
 * échappés, et `://` coupé par une espace sans chasse pour qu'aucun lien ne se forme.
 */
export function safeLine(text: string, max: number = MAX_LINE): string {
  const line = text
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  const parts = Array.from(graphemes.segment(line), (g) => g.segment);
  const short = parts.length > max ? `${parts.slice(0, max - 1).join('')}…` : line;
  const safe = escapeMarkdown(short).replace(/:\/\//g, ':\u200b//');
  return safe === '' ? '(sans titre)' : safe;
}
