import type { IncompleteSection } from '../config.js';
import type { DisabledModule } from '../core/Bot.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ModuleEvents, ScheduledTask } from '../core/Module.js';
import {
  formatHealthReport,
  formatTokenExpiration,
  type TokenThreshold,
} from '../format/health.js';
import { GitHubError } from '../services/GitHubHttp.js';
import type { TokenExpirationSource } from '../services/GitHubTokenClient.js';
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

/** Nombre de jours du calendrier (fuseau `timezone`) de `from` à `to` : 0 le jour même, 1 la veille. */
export function calendarDaysBetween(from: Date, to: Date, timezone: string): number {
  const day = (date: Date) => {
    const ymd = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(date);
    return Date.parse(`${ymd}T00:00:00Z`);
  };
  return Math.round((day(to) - day(from)) / DAY_MS);
}

export interface BotHealthDeps {
  readonly messenger: OwnerMessenger;
  /** Modules dont `start()` a échoué (en pratique `() => bot.disabledModules()`). */
  readonly disabledModules: () => readonly DisabledModule[];
  /** Sections de config incomplètes (`config.incomplete`). */
  readonly incomplete: readonly IncompleteSection[];
  readonly logger: Logger;
  readonly token?: TokenCheckDeps;
}

/**
 * À la connexion (`ready`), envoie un seul DM qui liste les modules désactivés (config incomplète
 * ou `start()` en échec). Rien si la liste est vide. Une seule fois par démarrage, même si
 * `clientReady` revient. À enregistrer en dernier : tous les `start()` sont alors passés.
 */
export class BotHealth implements Module {
  public readonly name = 'bot-health';
  public readonly events: Partial<ModuleEvents>;
  public readonly tasks: readonly ScheduledTask[];
  private readonly messenger: OwnerMessenger;
  private readonly disabledModules: () => readonly DisabledModule[];
  private readonly incomplete: readonly IncompleteSection[];
  private readonly logger: Logger;
  private readonly token: TokenCheckDeps | undefined;
  private reported = false;

  public constructor(deps: BotHealthDeps) {
    this.messenger = deps.messenger;
    this.disabledModules = deps.disabledModules;
    this.incomplete = deps.incomplete;
    this.logger = deps.logger;
    this.events = { ready: () => this.report() };
    this.token = deps.token;
    this.tasks = deps.token
      ? [{ name: 'token-expiration', cron: deps.token.cron, run: () => this.checkToken() }]
      : [];
  }

  /**
   * Un DM quand l'expiration du jeton tombe dans 7 jours ou moins, puis un autre dans moins de
   * 24 h. Chaque seuil n'est envoyé qu'une fois par date d'expiration : un nouveau jeton réarme.
   */
  public async checkToken(): Promise<void> {
    if (!this.token) return;
    const { source, state, timezone } = this.token;
    let expiration: Date | null;
    try {
      expiration = await source.tokenExpiration();
    } catch (error) {
      // Seul le code : ni l'URL, ni les en-têtes, ni le jeton.
      const code = error instanceof GitHubError ? error.code : 'erreur';
      this.logger.warn('expiration du jeton GitHub illisible', { code });
      return;
    }
    if (expiration === null) return;
    const now = (this.token.now ?? (() => new Date()))();
    // En jours du calendrier dans le fuseau : le contrôle n'a lieu qu'une fois par jour, donc
    // « la veille » se juge sur la date, pas sur un reste de 24 h.
    const days = calendarDaysBetween(now, expiration, timezone);
    const threshold: TokenThreshold | undefined = days <= 1 ? 1 : days <= 7 ? 7 : undefined;
    if (threshold === undefined) return;
    const key = `health:token-expiration:${expiration.toISOString()}`;
    const sent = await state.get(key);
    if (sent === '1' || (sent === '7' && threshold === 7)) return;
    const expired = expiration.getTime() <= now.getTime();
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

  public async report(): Promise<void> {
    // Marqué avant l'envoi : un second `ready` pendant l'envoi ou après un échec ne renvoie rien.
    if (this.reported) return;
    this.reported = true;
    const disabled = this.disabledModules();
    const text = formatHealthReport(this.incomplete, disabled);
    if (text === undefined) return;
    await this.messenger.send(text);
    this.logger.warn('DM des modules désactivés envoyé', {
      incomplete: this.incomplete.map((s) => s.module).join(','),
      failed: disabled.map((m) => m.name).join(','),
    });
  }
}
