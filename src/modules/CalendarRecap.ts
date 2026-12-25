import type { Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatAgenda, localDate } from '../format/agenda.js';
import {
  CalendarUnavailableError,
  type CalendarClient,
  type CalendarUnavailableReason,
} from '../services/CalendarClient.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';

export interface CalendarRecapConfig {
  /** Heure du récap (`AGENDA_CRON`, fuseau `timezone`). */
  readonly cron: string;
  /** Fuseau `TZ` : bornes du jour et heures affichées. */
  readonly timezone: string;
}

export interface CalendarRecapDeps {
  readonly calendar: CalendarClient;
  readonly messenger: OwnerMessenger;
  readonly config: CalendarRecapConfig;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const REASONS: Record<CalendarUnavailableReason | 'unexpected', string> = {
  credentials: 'clé du compte de service absente ou invalide',
  forbidden: 'accès refusé, agenda non partagé avec le compte de service',
  'not-found': 'agenda introuvable ou non partagé',
  network: 'erreur réseau',
  service: 'Google Agenda ne répond pas',
  unknown: 'erreur de Google Agenda',
  unexpected: 'erreur inattendue',
};

/** Chaque matin, les événements du jour du Google Agenda en DM au propriétaire. */
export class CalendarRecap implements Module {
  public readonly name = 'calendar';
  public readonly tasks: readonly ScheduledTask[];
  private readonly calendar: CalendarClient;
  private readonly messenger: OwnerMessenger;
  private readonly timezone: string;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: CalendarRecapDeps) {
    this.calendar = deps.calendar;
    this.messenger = deps.messenger;
    this.timezone = deps.config.timezone;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'morning-agenda', cron: deps.config.cron, run: () => this.sendAgenda() }];
  }

  /** Envoie l'agenda du jour, ou un DM court « Agenda indisponible (raison) ». */
  public async sendAgenda(): Promise<void> {
    const date = localDate(this.now(), this.timezone);
    let text: string;
    try {
      const events = await this.calendar.listEventsForDay(date, this.timezone);
      text = formatAgenda(events, { date, tz: this.timezone });
    } catch (error) {
      const reason = error instanceof CalendarUnavailableError ? error.reason : 'unexpected';
      // Une seule ligne : la raison et le statut, jamais l'erreur brute (requête, en-têtes, clé).
      this.logger.warn('agenda indisponible', {
        reason,
        status: error instanceof CalendarUnavailableError ? error.status : undefined,
        error: error instanceof CalendarUnavailableError ? undefined : errorName(error),
      });
      await this.messenger.send(`Agenda indisponible (${REASONS[reason]})`);
      return;
    }
    await this.messenger.send(text);
    this.logger.info('agenda envoyé', { date });
  }
}

/** Nom seul (pas le message) d'une erreur inattendue. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'erreur non standard';
}
