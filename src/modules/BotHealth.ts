import type { IncompleteSection } from '../config.js';
import type { DisabledModule } from '../core/Bot.js';
import type { Logger } from '../core/Logger.js';
import type { Module, ModuleEvents } from '../core/Module.js';
import { formatHealthReport } from '../format/health.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';

export interface BotHealthDeps {
  readonly messenger: OwnerMessenger;
  /** Modules dont `start()` a échoué (en pratique `() => bot.disabledModules()`). */
  readonly disabledModules: () => readonly DisabledModule[];
  /** Sections de config incomplètes (`config.incomplete`). */
  readonly incomplete: readonly IncompleteSection[];
  readonly logger: Logger;
}

/**
 * À la connexion (`ready`), envoie un seul DM qui liste les modules désactivés (config incomplète
 * ou `start()` en échec). Rien si la liste est vide. Une seule fois par démarrage, même si
 * `clientReady` revient. À enregistrer en dernier : tous les `start()` sont alors passés.
 */
export class BotHealth implements Module {
  public readonly name = 'bot-health';
  public readonly events: Partial<ModuleEvents>;
  private readonly messenger: OwnerMessenger;
  private readonly disabledModules: () => readonly DisabledModule[];
  private readonly incomplete: readonly IncompleteSection[];
  private readonly logger: Logger;
  private reported = false;

  public constructor(deps: BotHealthDeps) {
    this.messenger = deps.messenger;
    this.disabledModules = deps.disabledModules;
    this.incomplete = deps.incomplete;
    this.logger = deps.logger;
    this.events = { ready: () => this.report() };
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
