import type { IncompleteSection } from '../config.js';
import type { DisabledModule } from '../core/Bot.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ModuleEvents, ScheduledTask } from '../core/Module.js';
import { formatHealthReport, formatTokenExpiration } from '../format/health.js';
import { GitHubError } from '../services/GitHubHttp.js';
import type { TokenExpirationSource } from '../services/GitHubTokenClient.js';
import type { ChannelIssue } from '../services/ChannelMessenger.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { StateStore } from '../services/StateStore.js';

/** Contrôle quotidien de l'expiration du jeton GitHub (absent si le récap GitHub n'est pas configuré). */
export interface TokenCheckDeps {
  readonly source: TokenExpirationSource;
  readonly state: StateStore;
  /** Heure du contrôle (`HEALTH_CRON`). */
  readonly cron: string;
  readonly timezone: string;
  readonly now?: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * DM quand GitHub refuse le jeton (401 : expiré ou révoqué). Jamais une partie du jeton.
 */
export const TOKEN_REJECTED_DM = [
  '**Jeton GitHub du bot refusé (401)**',
  "Il a expiré ou a été révoqué. Sans jeton valide, les modules GitHub s'arrêtent.",
  'Crée un nouveau jeton sur <https://github.com/settings/personal-access-tokens>, remplace `GITHUB_TOKEN` sur la VM, puis redémarre le service.',
].join('\n');

/** Seuils mémorisés par date d'expiration : 7 jours, la veille, puis « a expiré ». */
type SentThreshold = 7 | 1 | 0;

/**
 * Seuil lu dans l'état, comparé au texte exact : `Number('')` vaudrait 0 (« a expiré » déjà envoyé)
 * et ferait taire tous les rappels. Toute autre valeur (vide, texte) est inconnue : `undefined`.
 */
function parseSentThreshold(value: string | undefined): SentThreshold | undefined {
  return ([7, 1, 0] as const).find((threshold) => String(threshold) === value);
}

/**
 * Nombre de jours du calendrier (fuseau `timezone`) de `from` à `to` : 0 le jour même, 1 la veille.
 * Année, mois et jour lus par `formatToParts`, sans dépendre du format d'une locale.
 */
export function calendarDaysBetween(from: Date, to: Date, timezone: string): number {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
  });
  const day = (date: Date) => {
    const parts = format.formatToParts(date);
    const part = (type: 'year' | 'month' | 'day') =>
      Number(parts.find((p) => p.type === type)?.value);
    return Date.UTC(part('year'), part('month') - 1, part('day'));
  };
  return Math.round((day(to) - day(from)) / DAY_MS);
}

export interface BotHealthDeps {
  readonly messenger: OwnerMessenger;
  /** Modules dont `start()` a échoué (en pratique `() => bot.disabledModules()`). */
  readonly disabledModules: () => readonly DisabledModule[];
  /** Sections de config incomplètes (`config.incomplete`). */
  readonly incomplete: readonly IncompleteSection[];
  /**
   * Résultat du contrôle du salon d'alertes, attendu avant le DM (en pratique
   * `() => alerts.channelIssue()`). Absent si les alertes ne sont pas configurées.
   */
  readonly alertsChannel?: (() => Promise<ChannelIssue | undefined>) | undefined;
  /** Code de l'erreur si l'état n'est gardé qu'en mémoire (en pratique `() => state.issue()`). */
  readonly stateIssue?: (() => string | undefined) | undefined;
  readonly logger: Logger;
  readonly token?: TokenCheckDeps | undefined;
}

/**
 * À la connexion (`ready`), envoie un seul DM qui liste les modules désactivés (config incomplète,
 * `start()` en échec, ou salon d'alertes public ou illisible) et dit si l'état n'est gardé qu'en
 * mémoire (`STATE_DIR` non inscriptible). Rien s'il n'y a rien à signaler. Une seule fois par
 * démarrage, même si `clientReady` revient. À enregistrer en dernier : tous les `start()` sont alors
 * passés.
 */
export class BotHealth implements Module {
  public readonly name = 'bot-health';
  public readonly events: Partial<ModuleEvents>;
  public readonly tasks: readonly ScheduledTask[];
  private readonly messenger: OwnerMessenger;
  private readonly disabledModules: () => readonly DisabledModule[];
  private readonly incomplete: readonly IncompleteSection[];
  private readonly alertsChannel: BotHealthDeps['alertsChannel'];
  private readonly stateIssue: BotHealthDeps['stateIssue'];
  private readonly logger: Logger;
  private readonly token: TokenCheckDeps | undefined;
  private reported = false;
  /** DM « jeton refusé » déjà envoyé depuis le démarrage. */
  private rejectedReported = false;

  public constructor(deps: BotHealthDeps) {
    this.messenger = deps.messenger;
    this.disabledModules = deps.disabledModules;
    this.incomplete = deps.incomplete;
    this.alertsChannel = deps.alertsChannel;
    this.stateIssue = deps.stateIssue;
    this.logger = deps.logger;
    this.events = { ready: () => this.report() };
    this.token = deps.token;
    this.tasks = deps.token
      ? [{ name: 'token-expiration', cron: deps.token.cron, run: () => this.checkToken() }]
      : [];
  }

  /**
   * Un DM quand l'expiration du jeton tombe dans 7 jours ou moins, un autre la veille, et un
   * dernier « a expiré » si l'échéance est passée. Chaque seuil n'est envoyé qu'une fois par date
   * d'expiration : un nouveau jeton réarme. Un 401 (jeton refusé) donne un seul DM par démarrage.
   */
  public async checkToken(): Promise<void> {
    if (!this.token) return;
    const { source, state, timezone } = this.token;
    let expiration: Date | null;
    try {
      expiration = await source.tokenExpiration();
    } catch (error) {
      // Seul le code : ni l'URL, ni les en-têtes, ni le jeton.
      const code = error instanceof GitHubError ? (errorCode(error) ?? 'erreur') : 'erreur';
      this.logger.warn('expiration du jeton GitHub illisible', { code });
      if (code === '401') await this.reportRejected();
      return;
    }
    if (expiration === null) return;
    const now = (this.token.now ?? (() => new Date()))();
    // En jours du calendrier dans le fuseau : le contrôle n'a lieu qu'une fois par jour, donc
    // « la veille » se juge sur la date, pas sur un reste de 24 h.
    const days = calendarDaysBetween(now, expiration, timezone);
    const expired = expiration.getTime() <= now.getTime();
    const threshold: SentThreshold | undefined = expired
      ? 0
      : days <= 1
        ? 1
        : days <= 7
          ? 7
          : undefined;
    if (threshold === undefined) return;
    const key = `health:token-expiration:${expiration.toISOString()}`;
    const sent = parseSentThreshold(await state.get(key));
    // Un seuil déjà envoyé, ou un plus proche de l'échéance : rien de nouveau à dire.
    if (sent !== undefined && sent <= threshold) return;
    try {
      await this.messenger.send(formatTokenExpiration(expiration, days, expired, timezone));
    } catch (error) {
      // Seuil non mémorisé : il repart au contrôle suivant.
      this.logger.error("échec du DM d'expiration du jeton GitHub", {
        code: errorCode(error) ?? 'erreur',
      });
      return;
    }
    await state.set(key, String(threshold));
    this.logger.warn("DM d'expiration du jeton GitHub envoyé", { threshold });
  }

  /** Un seul DM « jeton refusé » par démarrage ; un échec d'envoi le laisse repartir au contrôle suivant. */
  private async reportRejected(): Promise<void> {
    if (this.rejectedReported) return;
    try {
      await this.messenger.send(TOKEN_REJECTED_DM);
    } catch (error) {
      this.logger.error('échec du DM de jeton GitHub refusé', {
        code: errorCode(error) ?? 'erreur',
      });
      return;
    }
    this.rejectedReported = true;
    this.logger.warn('DM de jeton GitHub refusé envoyé');
  }

  public async report(): Promise<void> {
    // Marqué avant l'envoi : un second `ready` pendant l'envoi ou après un échec ne renvoie rien.
    if (this.reported) return;
    this.reported = true;
    const disabled = this.disabledModules();
    const channelIssue = await this.alertsChannel?.();
    const stateIssue = this.stateIssue?.();
    const text = formatHealthReport(this.incomplete, disabled, channelIssue, stateIssue);
    if (text === undefined) return;
    await this.messenger.send(text);
    this.logger.warn('DM de santé envoyé', {
      incomplete: this.incomplete.map((s) => s.module).join(','),
      failed: disabled.map((m) => m.name).join(','),
      ...(channelIssue && { alertsChannel: channelIssue }),
      ...(stateIssue !== undefined && { state: stateIssue }),
    });
  }
}
