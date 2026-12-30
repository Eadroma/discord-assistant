import type { APIEmbed } from 'discord.js';
import { REPO } from '../services/githubPatterns.js';
import { clock, longDate } from './agenda.js';
import { escapeMarkdown } from './markdown.js';
import { SAFE_URL } from './pendingPrs.js';

/** Longueur maximale d'un texte écrit par l'auteur d'un commit ou d'une PR, en graphèmes. */
export const MAX_LINE = 120;
/** Nom de workflow dans la notification : court, pour que le lien reste visible sur mobile. */
export const MAX_NOTIFIED_WORKFLOW = 40;
/** Workflows nommés dans la notification : au-delà, seul leur nombre est donné. */
export const MAX_NOTIFIED_NAMES = 3;
/** Alertes par page de l'encadré. */
export const ALERTS_PER_PAGE = 5;
/** Alertes gardées par jour : au-delà, les plus anciennes sont oubliées. */
export const MAX_ALERTS_PER_DAY = 200;
export const ALERTS_COLOR = 0x5865f2;
/** La description de l'encadré reste strictement sous cette longueur (limite de Discord). */
const DESCRIPTION_LIMIT = 4096;
/**
 * Longueurs essayées pour chaque texte de tiers, jusqu'à ce que la description tienne. La dernière
 * tient toujours : dépôt, numéro et lien sont bornés par {@link parseAlert}.
 */
const TEXT_LENGTHS = [MAX_LINE, 80, 40, 20] as const;

/** Début du `customId` des boutons, qui s'écrit `ci-alerts:<AAAA-MM-JJ>:<page>`. */
export const ALERTS_BUTTON_PREFIX = 'ci-alerts';
/** Date et page de 1 à 40 ({@link MAX_ALERTS_PER_DAY} / {@link ALERTS_PER_PAGE}), rien d'autre. */
const CUSTOM_ID = /^ci-alerts:(\d{4}-\d{2}-\d{2}):([1-9]|[1-3]\d|40)$/;

const REPO_MAX = 140; // 39 (compte) + 1 + 100 (dépôt), limites de GitHub.
const SHORT_SHA = /^[0-9a-f]{7}$/;
/** Dernier instant représentable par `Date`. */
const MAX_INSTANT = 8.64e15;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Run de CI de `main` : en échec, ou celui qui ramène `main` au vert. */
export interface RunAlert {
  readonly kind: 'ci-red' | 'ci-green';
  /** `propriétaire/nom`. */
  readonly repo: string;
  /** Id du run. */
  readonly id: number;
  /** Heure de l'alerte (ms). */
  readonly at: number;
  /** Nom du workflow (écrit dans le dépôt). */
  readonly workflow: string;
  /** SHA court (7 caractères). */
  readonly sha: string;
  /** Voir {@link commitTitle}. */
  readonly title: string;
}

/** PR dont la CI est verte, sans changement demandé sur GitHub. */
export interface PrAlert {
  readonly kind: 'pr-green';
  readonly repo: string;
  /** Numéro de la PR. */
  readonly id: number;
  readonly at: number;
  readonly title: string;
}

/** Alerte du jour, telle qu'elle est stockée : du contenu public de GitHub, sans login ni e-mail. */
export type Alert = RunAlert | PrAlert;

/**
 * Titre d'un commit : sa première ligne non vide, jamais le message complet. Pour un commit de
 * fusion de GitHub (« Merge pull request #7 from compte/branche »), c'est le titre de la PR, écrit
 * plus bas : la première ligne cite un login.
 */
export function commitTitle(message: string): string {
  const lines = message.split(/\r?\n/).filter((line) => line.trim() !== '');
  const merge = /^\s*(Merge pull request #\d+) from /.exec(lines[0] ?? '');
  return oneLine((merge ? (lines[1] ?? merge[1]) : lines[0]) ?? '');
}

/**
 * Alerte relue de l'état, ou `undefined` si un champ n'a pas la forme attendue. Les textes ne sont
 * pas jugés ici : ils passent par {@link safeLine} à chaque affichage.
 */
export function parseAlert(raw: unknown): Alert | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const { kind, repo, id, at, title, workflow, sha } = raw as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length > REPO_MAX || !REPO.test(repo)) return undefined;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return undefined;
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at > MAX_INSTANT) {
    return undefined;
  }
  if (typeof title !== 'string') return undefined;
  if (kind === 'pr-green') return { kind, repo, id, at, title };
  if (kind !== 'ci-red' && kind !== 'ci-green') return undefined;
  if (typeof workflow !== 'string' || typeof sha !== 'string' || !SHORT_SHA.test(sha)) {
    return undefined;
  }
  return { kind, repo, id, at, workflow, sha, title };
}

export interface AlertsPage {
  readonly embed: APIEmbed;
  /** Page affichée, ramenée entre 1 et `pages`. */
  readonly page: number;
  readonly pages: number;
}

/**
 * Page `page` de l'encadré du jour `date`. `alerts` : de la plus récente à la plus ancienne, au
 * moins une. Fonction pure.
 */
export function formatAlertsPage(
  alerts: readonly Alert[],
  options: { readonly date: string; readonly page: number; readonly tz: string },
): AlertsPage {
  const { date, tz } = options;
  const pages = Math.max(1, Math.ceil(alerts.length / ALERTS_PER_PAGE));
  const page = Math.min(Math.max(options.page, 1), pages);
  const shown = alerts.slice((page - 1) * ALERTS_PER_PAGE, page * ALERTS_PER_PAGE);

  let description = '';
  for (const max of TEXT_LENGTHS) {
    description = [countLine(alerts), ...shown.map((a) => formatAlert(a, tz, max))].join('\n\n');
    if (description.length < DESCRIPTION_LIMIT) break;
  }
  const updated = clock(alerts[0]?.at ?? 0, tz);
  return {
    embed: {
      color: ALERTS_COLOR,
      title: `Alertes CI et PR · ${longDate(date)}`,
      description,
      footer: {
        text: `Page ${String(page)}/${String(pages)} · plus récentes en premier · mis à jour à ${updated}`,
      },
    },
    page,
    pages,
  };
}

/** Libellés de l'encadré, et du décompte au singulier puis au pluriel, dans l'ordre du décompte. */
const LABELS = {
  'ci-red': { label: '🔴 **CI en échec**', one: 'échec CI', many: 'échecs CI' },
  'pr-green': { label: '🟢 **CI verte**', one: 'CI verte', many: 'CI vertes' },
  'ci-green': { label: '✅ **CI rétablie**', one: 'CI rétablie', many: 'CI rétablies' },
} as const satisfies Record<Alert['kind'], unknown>;

/** « 2 échecs CI · 2 CI vertes · 2 CI rétablies », sans les types absents. */
function countLine(alerts: readonly Alert[]): string {
  return Object.entries(LABELS)
    .flatMap(([kind, { one, many }]) => {
      const count = alerts.filter((alert) => alert.kind === kind).length;
      return count === 0 ? [] : [`${String(count)} ${count > 1 ? many : one}`];
    })
    .join(' · ');
}

function formatAlert(alert: Alert, tz: string, max: number): string {
  const head = `${clock(alert.at, tz)} · ${LABELS[alert.kind].label} · ${repoName(alert.repo)}`;
  const title = safeLine(alert.title, max);
  const base = `https://github.com/${alert.repo}`;
  if (alert.kind === 'pr-green') {
    const link = safeLink('Voir la PR', `${base}/pull/${String(alert.id)}`);
    return `${head} #${String(alert.id)}\n${title} · ${link}`;
  }
  const link = safeLink('Voir le run', `${base}/actions/runs/${String(alert.id)}`);
  return `${head}\n${safeLine(alert.workflow, max)} · \`${alert.sha}\` ${title} · ${link}`;
}

/**
 * Message séparé quand des workflows de `main` passent au rouge ; `workflows` : leurs noms, chacun
 * coupé à {@link MAX_NOTIFIED_WORKFLOW}, sans les vides. Les {@link MAX_NOTIFIED_NAMES} premiers
 * sont affichés, puis « + N » ; `url` : lien de l'encadré du jour, s'il existe.
 */
export function formatMainRed(repo: string, workflows: readonly string[], url?: string): string {
  const names = workflows.filter((name) => oneLine(name) !== '');
  const shown = names
    .slice(0, MAX_NOTIFIED_NAMES)
    .map((name) => safeLine(name, MAX_NOTIFIED_WORKFLOW))
    .join(', ');
  const more = names.length - MAX_NOTIFIED_NAMES;
  const list = `${shown === '' ? '' : ` · ${shown}`}${more > 0 ? ` + ${String(more)}` : ''}`;
  const text = `🔴 **CI en échec sur \`main\`** · ${repoName(repo)}${list}`;
  return url === undefined ? text : `${text} · [Voir les alertes du jour](${url})`;
}

/** Nom du dépôt sans son propriétaire. Validé par `REPO` : aucun caractère ne sort du code. */
function repoName(repo: string): string {
  return `\`${repo.slice(repo.indexOf('/') + 1)}\``;
}

/** Lien construit à partir du dépôt et de l'id validés, jamais lu de l'API ni de l'état. */
function safeLink(label: string, url: string): string {
  return SAFE_URL.test(url) ? `[${label}](${url})` : label;
}

export function alertsCustomId(date: string, page: number): string {
  return `${ALERTS_BUTTON_PREFIX}:${date}:${String(page)}`;
}

/** Date et page d'un `customId`, ou `undefined` s'il n'a pas exactement la forme attendue. */
export function parseAlertsCustomId(
  customId: string,
): { readonly date: string; readonly page: number } | undefined {
  const match = CUSTOM_ID.exec(customId);
  return match?.[1] === undefined ? undefined : { date: match[1], page: Number(match[2]) };
}

/**
 * Texte écrit par un tiers, sur une seule ligne (voir {@link oneLine}) : Markdown, mentions et
 * chevrons échappés, et `://` coupé par une espace sans chasse pour qu'aucun lien ne se forme.
 */
export function safeLine(text: string, max: number = MAX_LINE): string {
  const safe = escapeMarkdown(oneLine(text, max)).replace(/:\/\//g, ':\u200b//');
  return safe === '' ? '(sans titre)' : safe;
}

/**
 * Caractères de contrôle et de direction (bidi) retirés, espaces regroupés, coupé à `max`
 * graphèmes. Un graphème peut être très long (accents empilés) : le tout est aussi borné à
 * 2 × `max` unités UTF-16.
 */
export function oneLine(text: string, max: number = MAX_LINE): string {
  const line = text
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim();
  const parts = Array.from(graphemes.segment(line), (g) => g.segment);
  if (parts.length <= max && line.length <= 2 * max) return line;
  let short = '';
  for (const part of parts.slice(0, max - 1)) {
    if (short.length + part.length >= 2 * max) break;
    short += part;
  }
  return `${short}…`;
}
