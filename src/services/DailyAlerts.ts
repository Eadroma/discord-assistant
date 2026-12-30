import { ButtonBuilder, ButtonStyle, EmbedBuilder } from 'discord.js';
import { errorCode, type Logger } from '../core/Logger.js';
import { localDate } from '../format/agenda.js';
import {
  alertsCustomId,
  formatAlertsPage,
  formatMainRed,
  MAX_ALERTS_PER_DAY,
  oneLine,
  parseAlert,
  type Alert,
} from '../format/alerts.js';
import {
  InvalidMessageError,
  type ChannelMessenger,
  type EmbedMessage,
} from './ChannelMessenger.js';
import type { StateStore } from './StateStore.js';

/** Clé de `state.json` : les alertes d'un seul jour. */
export const DAY_KEY = 'alerts:day';

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SNOWFLAKE = /^\d{17,20}$/;

/** Alerte à ajouter : l'heure est posée par {@link DailyAlerts.add}. */
export type NewAlert = Alert extends infer A ? (A extends Alert ? Omit<A, 'at'> : never) : never;

interface Day {
  /** `AAAA-MM-JJ` dans le fuseau du bot. */
  readonly date: string;
  /** De la plus récente à la plus ancienne. */
  readonly alerts: Alert[];
  /** Message qui porte l'encadré du jour, une fois posté. */
  messageId?: string | undefined;
  /** Vrai si des alertes ne sont pas encore dans l'encadré. */
  dirty: boolean;
  /** Encadré d'un jour passé, dont les boutons restent à retirer. */
  archive?: string | undefined;
}

export interface DailyAlertsDeps {
  readonly channel: Pick<ChannelMessenger, 'post' | 'edit' | 'messageUrl'>;
  readonly channelId: string;
  readonly state: StateStore;
  /** Fuseau qui découpe les jours et donne les heures (`TZ`). */
  readonly timezone: string;
  readonly logger: Logger;
  readonly now?: () => Date;
}

/**
 * Encadré des alertes du jour : un seul message par jour, posté à la première alerte puis modifié.
 * Au changement de jour, les alertes de la veille sont effacées de l'état et les boutons de son
 * encadré retirés ; son contenu ne change pas.
 *
 * Les alertes sont écrites dans l'état avant d'être affichées : si Discord refuse, le prochain
 * {@link sync} réessaie, même après un redémarrage le même jour.
 *
 * Les opérations passent l'une après l'autre : un clic ne peut pas recouvrir une nouvelle alerte.
 */
export class DailyAlerts {
  private readonly channel: DailyAlertsDeps['channel'];
  private readonly channelId: string;
  private readonly state: StateStore;
  private readonly timezone: string;
  private readonly logger: Logger;
  private readonly now: () => Date;
  /** Lu une seule fois depuis `StateStore`, puis tenu en mémoire. */
  private memory: Day | undefined;
  private queue: Promise<void> = Promise.resolve();
  /** Dernier code journalisé par message : une erreur répétée n'est écrite qu'une fois. */
  private readonly reported = new Map<string, string>();

  public constructor(deps: DailyAlertsDeps) {
    this.channel = deps.channel;
    this.channelId = deps.channelId;
    this.state = deps.state;
    this.timezone = deps.timezone;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  /** Au démarrage, avant la connexion : efface les alertes d'un jour passé. N'appelle pas Discord. */
  public purge(): Promise<void> {
    return this.exclusive(async () => {
      const day = await this.load();
      const today = this.today();
      if (day.date === today) return;
      this.reportLost(day);
      await this.open(today, day.messageId ?? day.archive);
    });
  }

  /**
   * Ajoute une alerte au jour en cours, dans l'état seulement : {@link sync} l'affiche. Les textes
   * de tiers sont coupés à la longueur affichée, pour borner `state.json`.
   */
  public add(alert: NewAlert): Promise<void> {
    return this.exclusive(async () => {
      const day = await this.current();
      const at = this.now().getTime();
      const title = oneLine(alert.title);
      day.alerts.unshift(
        alert.kind === 'pr-green'
          ? { ...alert, title, at }
          : { ...alert, title, workflow: oneLine(alert.workflow), at },
      );
      day.alerts.splice(MAX_ALERTS_PER_DAY);
      day.dirty = true;
      await this.save();
    });
  }

  /**
   * Affiche ce qui ne l'est pas encore, à la page 1, et archive l'encadré de la veille. Faux si
   * Discord a refusé : l'échec est journalisé et l'encadré reste à mettre à jour.
   */
  public sync(): Promise<boolean> {
    return this.exclusive(async () => {
      const day = await this.current();
      await this.removeArchivedButtons(day);
      if (!day.dirty) return true;
      return this.attempt("échec de l'envoi dans le salon d'alertes", async () => {
        await this.show(day, this.page(day, 1));
        day.dirty = false;
        await this.save();
      });
    });
  }

  /**
   * Prévient, dans un message séparé, que `workflows` sont passés au rouge sur `main` de `repo`
   * (nom vide s'il est inconnu). Le lien de l'encadré manque si l'alerte date de la veille et que
   * rien n'est encore arrivé aujourd'hui. Faux si Discord a refusé.
   */
  public notifyMainRed(repo: string, workflows: readonly string[]): Promise<boolean> {
    return this.exclusive(async () => {
      const { messageId } = await this.current();
      return this.attempt("échec de la notification dans le salon d'alertes", async () => {
        const url =
          messageId === undefined
            ? undefined
            : await this.channel.messageUrl(this.channelId, messageId);
        const content = formatMainRed(repo, workflows, url);
        await this.channel.post(this.channelId, { content, buttons: [] });
      });
    });
  }

  /**
   * Affiche la page `page` dans l'encadré `messageId`. Faux, sans rien modifier, si ce n'est pas
   * l'encadré du jour. Lève l'erreur de Discord s'il refuse.
   */
  public showPage(messageId: string, date: string, page: number): Promise<boolean> {
    return this.exclusive(async () => {
      const day = await this.load();
      const active = day.date === date && date === this.today() && day.messageId === messageId;
      if (!active || day.alerts.length === 0) return false;
      await this.channel.edit(this.channelId, messageId, this.page(day, page));
      return true;
    });
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private today(): string {
    return localDate(this.now(), this.timezone);
  }

  /**
   * Jour en cours. S'il vient de changer, la veille est effacée ; ses alertes pas encore affichées
   * le sont d'abord, une dernière fois.
   */
  private async current(): Promise<Day> {
    const day = await this.load();
    const today = this.today();
    if (day.date === today) return day;
    let archive = day.messageId ?? day.archive;
    if (day.dirty) {
      try {
        await this.show(day, { ...this.page(day, 1), buttons: [] });
        archive = day.archive;
      } catch {
        this.reportLost(day);
      }
    }
    return this.open(today, archive);
  }

  private async open(date: string, archive: string | undefined): Promise<Day> {
    const day: Day = { date, alerts: [], dirty: false, archive };
    this.memory = day;
    await this.save();
    return day;
  }

  private reportLost(day: Day): void {
    if (day.dirty) this.logger.warn('alertes de la veille effacées avant leur affichage');
  }

  /** Modifie l'encadré du jour, ou le poste s'il n'existe pas (ou plus). */
  private async show(day: Day, message: EmbedMessage): Promise<void> {
    if (day.messageId !== undefined) {
      try {
        await this.channel.edit(this.channelId, day.messageId, message);
        return;
      } catch (error) {
        if (!(error instanceof InvalidMessageError)) throw error;
        day.messageId = undefined;
      }
    }
    day.messageId = await this.channel.post(this.channelId, message);
  }

  /** Encadré supprimé entre-temps : rien à retirer. Autre échec : nouvel essai au prochain sync. */
  private async removeArchivedButtons(day: Day): Promise<void> {
    const { archive } = day;
    if (archive === undefined) return;
    await this.attempt("échec de l'archivage de l'encadré de la veille", async () => {
      try {
        await this.channel.edit(this.channelId, archive, { buttons: [] });
      } catch (error) {
        if (!(error instanceof InvalidMessageError)) throw error;
      }
      day.archive = undefined;
      await this.save();
    });
  }

  private page(day: Day, wanted: number): EmbedMessage {
    const { date } = day;
    const { embed, page, pages } = formatAlertsPage(day.alerts, {
      date,
      page: wanted,
      tz: this.timezone,
    });
    const button = (label: string, target: number, enabled: boolean) =>
      new ButtonBuilder()
        .setCustomId(alertsCustomId(date, target))
        .setLabel(label)
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!enabled);
    return {
      embed: new EmbedBuilder(embed),
      buttons:
        pages === 1
          ? []
          : [
              button('◀ Plus récentes', page - 1, page > 1),
              button('Plus anciennes ▶', page + 1, page < pages),
            ],
    };
  }

  /** Vrai si `action` réussit ; sinon journalise `message` avec le code, une fois par code. */
  private async attempt(message: string, action: () => Promise<void>): Promise<boolean> {
    try {
      await action();
      this.reported.delete(message);
      return true;
    } catch (error) {
      const code = errorCode(error) ?? 'erreur';
      if (this.reported.get(message) !== code) this.logger.error(message, { code });
      this.reported.set(message, code);
      return false;
    }
  }

  private async load(): Promise<Day> {
    this.memory ??= (await this.read()) ?? { date: this.today(), alerts: [], dirty: false };
    return this.memory;
  }

  /** Lecture tolérante : illisible = liste vide ; une alerte mal formée est ignorée, les autres restent. */
  private async read(): Promise<Day | undefined> {
    try {
      const raw = await this.state.get(DAY_KEY);
      if (raw === undefined) return undefined;
      const { day, ignored } = parseDay(raw);
      if (ignored) this.logger.warn('alertes du jour en partie illisibles', { code: INVALID_CODE });
      return day;
    } catch (error) {
      this.logger.warn('alertes du jour illisibles, liste vide', {
        code: errorCode(error) ?? INVALID_CODE,
      });
      return undefined;
    }
  }

  /** Si l'écriture échoue, la mémoire reste la référence. */
  private async save(): Promise<void> {
    await this.attempt("échec de l'écriture des alertes du jour", () =>
      this.state.set(DAY_KEY, JSON.stringify(this.memory)),
    );
  }
}

const INVALID_CODE = 'etat-invalide';

function parseDay(raw: string): { readonly day: Day; readonly ignored: boolean } {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) throw new TypeError('forme');
  const { date, alerts, messageId, archive, dirty } = parsed as Record<string, unknown>;
  if (typeof date !== 'string' || !DATE.test(date) || !Array.isArray(alerts)) {
    throw new TypeError('forme');
  }
  const kept = (alerts as unknown[]).slice(0, MAX_ALERTS_PER_DAY);
  const valid = kept.flatMap((item) => parseAlert(item) ?? []);
  const day: Day = { date, alerts: valid, dirty: dirty === true && valid.length > 0 };
  if (isSnowflake(messageId)) day.messageId = messageId;
  if (isSnowflake(archive)) day.archive = archive;
  return { day, ignored: valid.length < alerts.length };
}

function isSnowflake(value: unknown): value is string {
  return typeof value === 'string' && SNOWFLAKE.test(value);
}
