import type { IncompleteSection } from '../config.js';
import type { DisabledModule } from '../core/Bot.js';
import type { ChannelIssue } from '../services/ChannelMessenger.js';

export const HEALTH_HEADER = 'Modules désactivés au démarrage';
export const STATE_HEADER = 'État du bot gardé en mémoire';

/** Lignes du DM quand les alertes CI et PR restent inactives à cause de leur salon. */
const CHANNEL_ISSUES: Readonly<Record<ChannelIssue, string>> = {
  'salon-public':
    "- `ci-pr-alerts` : salon d'alertes public (`@everyone` peut le voir), aucune alerte envoyée",
  'salon-illisible':
    "- `ci-pr-alerts` : permissions du salon d'alertes illisibles, aucune alerte envoyée",
};

/**
 * Texte du DM de santé : une ligne par module désactivé (config incomplète, puis échec de
 * `start()`, puis salon d'alertes refusé), puis un paragraphe si l'état ne peut pas être enregistré
 * (`stateIssue`, code de l'erreur). Renvoie `undefined` s'il n'y a rien à signaler : pas de DM.
 * Ne contient que des noms de modules, des noms de variables et des codes au format `SAFE_CODE`
 * (`errorCode`, sans espace ni accent grave) : rien qui vienne d'un message d'erreur ou d'une valeur.
 */
export function formatHealthReport(
  incomplete: readonly IncompleteSection[],
  disabled: readonly DisabledModule[],
  channelIssue?: ChannelIssue,
  stateIssue?: string,
): string | undefined {
  const lines = [
    ...incomplete.map((section) => `- ${code(section.module)} : ${incompleteReason(section)}`),
    ...disabled.map(
      (module) => `- ${code(module.name)} : échec du démarrage (${code(module.code)})`,
    ),
    ...(channelIssue === undefined ? [] : [CHANNEL_ISSUES[channelIssue]]),
  ];
  const paragraphs = [
    ...(lines.length === 0 ? [] : [[`**${HEALTH_HEADER}**`, ...lines].join('\n')]),
    ...(stateIssue === undefined
      ? []
      : [
          `**${STATE_HEADER}**\nImpossible d'écrire dans \`STATE_DIR\` (${code(stateIssue)}). Les modules fonctionnent, mais l'état sera perdu au prochain arrêt : des alertes pourront être répétées.`,
        ]),
  ];
  return paragraphs.length === 0 ? undefined : paragraphs.join('\n\n');
}

/**
 * `STATUS_URL` est la seule variable de la section `sites` : absente, la section est vide et n'est pas
 * signalée. Présente ici, elle est donc posée mais refusée, pas manquante.
 */
function incompleteReason({ module, missing }: IncompleteSection): string {
  const names = missing.map(code).join(', ');
  return module === 'sites'
    ? `configuration invalide (${names})`
    : `configuration incomplète, manque ${names}`;
}

/** En code inline : `_` et `*` des noms de variables ne deviennent pas de la mise en forme. */
function code(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``;
}

/** Seuil d'alerte d'expiration du jeton GitHub : 7 jours, puis la veille. */
export type TokenThreshold = 7 | 1;

/**
 * Texte du DM d'expiration du jeton : quand (en jours du calendrier), la date, et où le renouveler.
 * Jamais une partie du jeton.
 */
export function formatTokenExpiration(
  expiration: Date,
  days: number,
  expired: boolean,
  timezone: string,
): string {
  const date = new Intl.DateTimeFormat('fr-FR', {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: timezone,
  }).format(expiration);
  const when = expired
    ? 'a expiré'
    : days <= 0
      ? "expire aujourd'hui"
      : days === 1
        ? 'expire demain'
        : `expire dans ${String(days)} jours`;
  return [
    `**Jeton GitHub du bot : ${when}**`,
    `${expired ? 'Il a expiré' : 'Il expire'} le ${date}. Sans jeton valide, le récap GitHub s'arrête.`,
    'Crée un nouveau jeton sur <https://github.com/settings/personal-access-tokens>, remplace `GITHUB_TOKEN` sur la VM, puis redémarre le service.',
  ].join('\n');
}
