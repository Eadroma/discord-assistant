import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatDependabotAlerts, formatDependabotUnavailable } from '../format/dependabot.js';
import type { DependabotAlert, DependabotClient } from '../services/DependabotClient.js';
import { GitHubError } from '../services/GitHubHttp.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { StateStore } from '../services/StateStore.js';

/** Clé de `state.json` : tableau JSON des alertes déjà signalées (`propriétaire/nom#numéro`). */
export const SEEN_ALERTS_KEY = 'dependabotSeenAlerts';

/** Clé de `state.json` : code du dernier DM d'indisponibilité (`''` après un passage réussi). */
export const LAST_ERROR_KEY = 'dependabotLastError';

/** Code levé par `start()` quand aucun dépôt ne laisse lire ses alertes (droit absent du jeton). */
export const PERMISSION_CODE = 'permission-dependabot';

export interface DependabotAlertsDeps {
  readonly dependabot: DependabotClient;
  readonly messenger: OwnerMessenger;
  readonly state: StateStore;
  readonly config: { readonly cron: string };
  readonly logger: Logger;
}

/** Erreurs passagères au démarrage : le module reste actif, la tâche réessaiera. */
const TRANSIENT = /^(?:timeout|network|429|5\d\d)$/;

/**
 * Chaque jour (`DEPENDABOT_CRON`), un DM des alertes Dependabot ouvertes jamais signalées, de la
 * plus grave à la moins grave. Rien les jours sans nouvelle alerte. Les journaux ne contiennent que
 * des compteurs et des codes : ni dépôt (il peut être privé), ni paquet, ni faille.
 */
export class DependabotAlerts implements Module {
  public readonly name = 'dependabot-alerts';
  public readonly tasks: readonly ScheduledTask[];
  private readonly dependabot: DependabotClient;
  private readonly messenger: OwnerMessenger;
  private readonly state: StateStore;
  private readonly logger: Logger;

  public constructor(deps: DependabotAlertsDeps) {
    this.dependabot = deps.dependabot;
    this.messenger = deps.messenger;
    this.state = deps.state;
    this.logger = deps.logger;
    this.tasks = [{ name: 'daily-alerts', cron: deps.config.cron, run: () => this.check() }];
  }

  /**
   * Sonde les dépôts : si tous répondent 403, lève `GitHubError('permission-dependabot')` et le Bot
   * désactive le module. Une erreur passagère (délai, réseau, 5xx) est journalisée sans désactiver.
   */
  public async start(): Promise<void> {
    let repos: number;
    let forbidden: number;
    try {
      ({ repos, forbidden } = await this.dependabot.listOpenAlerts());
    } catch (error) {
      const code = errorCode(error) ?? 'erreur';
      if (!TRANSIENT.test(code)) throw error;
      this.logger.warn('sonde Dependabot indisponible, module gardé', { code });
      return;
    }
    if (repos > 0 && forbidden === repos) throw new GitHubError(PERMISSION_CODE);
    if (forbidden > 0) this.logger.info('dépôts sans alertes Dependabot ignorés', { forbidden });
  }

  /**
   * Envoie les nouvelles alertes puis les mémorise. Une erreur de lecture donne un DM court, une
   * seule fois tant que le code reste le même.
   */
  public async check(): Promise<void> {
    let alerts: readonly DependabotAlert[];
    try {
      const scan = await this.dependabot.listOpenAlerts();
      alerts = scan.alerts;
      if (scan.forbidden > 0) {
        this.logger.info('dépôts sans alertes Dependabot ignorés', { forbidden: scan.forbidden });
      }
      if (scan.truncated > 0) {
        this.logger.warn('listes Dependabot coupées à la limite de pages', {
          truncated: scan.truncated,
        });
      }
    } catch (error) {
      const code = errorCode(error) ?? 'erreur';
      this.logger.error('alertes Dependabot indisponibles', { code });
      if ((await this.state.get(LAST_ERROR_KEY)) !== code) {
        await this.messenger.send(formatDependabotUnavailable(code));
        await this.state.set(LAST_ERROR_KEY, code);
      }
      return;
    }
    // Lecture réussie : la prochaine erreur sera de nouveau signalée.
    if (((await this.state.get(LAST_ERROR_KEY)) ?? '') !== '')
      await this.state.set(LAST_ERROR_KEY, '');

    const seen = await this.readSeen();
    const fresh = alerts.filter((alert) => !seen.has(keyOf(alert)));
    this.logger.info('alertes Dependabot lues', { open: alerts.length, fresh: fresh.length });
    if (fresh.length === 0) return;

    await this.messenger.send(formatDependabotAlerts(fresh));
    // Mémorisées après l'envoi : un DM raté sera retenté le lendemain. Les alertes fermées restent
    // dans la liste, pour qu'une alerte rouverte (même numéro) ne soit pas signalée à nouveau.
    for (const alert of fresh) seen.add(keyOf(alert));
    await this.state.set(SEEN_ALERTS_KEY, JSON.stringify([...seen]));
  }

  /** Clés déjà signalées ; une valeur illisible est journalisée (sans contenu) et vaut vide. */
  private async readSeen(): Promise<Set<string>> {
    const raw = await this.state.get(SEEN_ALERTS_KEY);
    if (raw === undefined) return new Set();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.every((key) => typeof key === 'string')) {
        return new Set(parsed);
      }
    } catch {
      // Traité ci-dessous.
    }
    this.logger.warn('liste des alertes signalées illisible, ignorée');
    return new Set();
  }
}

function keyOf(alert: DependabotAlert): string {
  return `${alert.repo}#${String(alert.number)}`;
}
