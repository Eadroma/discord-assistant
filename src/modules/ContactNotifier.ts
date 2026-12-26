import { SnowflakeUtil, type Message } from 'discord.js';
import type { ContactConfig } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ModuleEvents } from '../core/Module.js';
import { formatContactMessage } from '../format/contact.js';
import { splitMessage } from '../format/split.js';
import { COUNTER, localDay, type DailyCounters } from '../services/DailyCounters.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { StateStore } from '../services/StateStore.js';

/** Clé de `state.json` : id du dernier message du salon de contact traité. */
export const LAST_CONTACT_MESSAGE_KEY = 'lastContactMessageId';
/** Messages rattrapés au plus après une coupure (une page de l'API Discord). */
export const CATCH_UP_LIMIT = 100;
export const MORE_MESSAGES_TEXT = "… et d'autres messages, voir le salon";
export const EMPTY_MESSAGE_TEXT = 'Message de contact sans texte, voir';
export const FAILED_MESSAGE_TEXT = "Un message de contact n'a pas pu être transféré, voir le salon";

/**
 * Historique du salon de contact, et de lui seul (la racine de composition le lie à
 * `CONTACT_CHANNEL_ID`). Au plus `limit` messages : les premiers après `after`, ou les plus récents
 * sans `after`, dans un ordre quelconque.
 */
export interface ContactHistory {
  fetch(options: { readonly after?: string; readonly limit: number }): Promise<readonly Message[]>;
}

/**
 * Issue d'un transfert : `sent` (tous les morceaux), `partial` (le premier au moins est parti),
 * `failed` (aucun), `ignored` (filtré).
 */
type Delivery = 'sent' | 'partial' | 'failed' | 'ignored';

const SNOWFLAKE = /^\d{17,20}$/;

export interface ContactNotifierDeps {
  readonly messenger: OwnerMessenger;
  readonly config: ContactConfig;
  /** Fuseau IANA de l'heure affichée dans le DM (`TZ`). */
  readonly timezone: string;
  readonly logger: Logger;
  /** Garde l'id du dernier message traité, jamais de contenu. */
  readonly state: StateStore;
  readonly history: ContactHistory;
  /** Compteur de contacts du bilan de la semaine (#31) ; absent = rien n'est compté. */
  readonly counters?: DailyCounters | undefined;
}

/**
 * Transfère en DM au propriétaire chaque message du salon de contact posté par le webhook du
 * formulaire. Seul l'id d'un message est journalisé : jamais son contenu, son auteur ni ses embeds.
 *
 * Rattrapage : à `ready`, les messages postérieurs au dernier id enregistré sont transférés du plus
 * ancien au plus récent (au plus {@link CATCH_UP_LIMIT}). Rattrapage et messages en direct passent
 * l'un après l'autre par une file ; un message déjà traité (snowflake ≤ au dernier traité, comparé en
 * `BigInt`) n'est pas renvoyé. Un message dont le premier morceau est parti est marqué traité.
 *
 * Échec total (aucun morceau parti) : l'état reste avant ce message et un « trou » est ouvert, avec un
 * seul DM d'alerte sans contenu. Tant qu'il est ouvert, chaque nouveau message du salon relance le
 * rattrapage depuis le trou au lieu d'être livré seul : le message en échec repart avant les suivants.
 * Le trou se referme quand un rattrapage va jusqu'au bout.
 */
export class ContactNotifier implements Module {
  public readonly name = 'contact';
  public readonly events: Partial<ModuleEvents> = {
    messageCreate: (message) => this.onMessage(message),
    ready: () => this.enqueue(() => this.catchUp()),
  };

  private readonly messenger: OwnerMessenger;
  private readonly config: ContactConfig;
  private readonly timezone: string;
  private readonly logger: Logger;
  private readonly state: StateStore;
  private readonly history: ContactHistory;
  private readonly counters: DailyCounters | undefined;
  private warnedEmpty = false;
  private warnedUnexpectedWebhook = false;
  /** Dernier message traité par ce processus (rattrapage ou direct). */
  private lastHandled: bigint | undefined;
  /** Dernier id écrit dans l'état (jamais reculé). */
  private lastSaved: bigint | undefined;
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  /** Trou ouvert : tout ce qui suit `gapAfter` reste à rattraper, dans l'ordre. */
  private gapAfter: bigint | undefined;

  public constructor(deps: ContactNotifierDeps) {
    this.messenger = deps.messenger;
    this.config = deps.config;
    this.timezone = deps.timezone;
    this.logger = deps.logger;
    this.state = deps.state;
    this.history = deps.history;
    this.counters = deps.counters;
  }

  public stop(): Promise<void> {
    this.stopped = true;
    return Promise.resolve();
  }

  /**
   * Transfère `message` s'il vient du webhook attendu dans le salon de contact ; ignore tout autre
   * message (un autre webhook dans ce salon : un seul avertissement, avec l'id du message). Renvoie `true` si le DM est parti. Une erreur d'envoi est
   * journalisée (id et code) et n'est pas relancée.
   */
  public async relay(message: Message): Promise<boolean> {
    return (await this.deliver(message)) === 'sent';
  }

  /** Comme {@link relay}, en distinguant l'échec partiel de l'échec total. */
  private async deliver(message: Message): Promise<Delivery> {
    if (!this.accepts(message)) return 'ignored';

    let text = formatContactMessage(message, this.timezone);
    if (text === undefined) {
      if (!this.warnedEmpty) {
        this.warnedEmpty = true;
        this.logger.warn('message de contact vide, intent Message Content activé ?', {
          messageId: message.id,
        });
      }
      // Sans texte (image seule, embed vide, intent absent…) : un DM court avec le lien, pour ne
      // jamais bloquer les messages suivants.
      text = `${EMPTY_MESSAGE_TEXT} : ${message.url}`;
    }

    // Morceau par morceau (chacun ≤ 2000, donc non redécoupé) pour savoir si le premier est parti.
    let sent = 0;
    try {
      for (const chunk of splitMessage(text)) {
        await this.messenger.send(chunk);
        sent++;
      }
      await this.countContact(message);
      return 'sent';
    } catch (error) {
      this.logger.error('échec du DM de contact', {
        messageId: message.id,
        code: errorCode(error) ?? 'inconnu',
      });
      if (sent > 0) {
        await this.countContact(message);
        return 'partial';
      }
      return 'failed';
    }
  }

  /**
   * +1 au compteur de contacts du jour où le message a été posté (fuseau `TZ`) : un message
   * rattrapé après une coupure compte pour son jour. Un nombre seulement ; un échec est journalisé
   * (code seul) et n'empêche rien.
   */
  private async countContact(message: Message): Promise<void> {
    if (this.counters === undefined) return;
    const at = message.createdAt instanceof Date ? message.createdAt : new Date();
    try {
      await this.counters.increment(localDay(at, this.timezone), COUNTER.contacts, 1);
    } catch (error) {
      this.logger.warn('compteur de contacts non enregistré', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  /**
   * Message en direct : file d'attente derrière un rattrapage en cours, sans doublon. Si un trou est
   * ouvert, relance le rattrapage depuis le trou (qui contient ce message) au lieu de le livrer seul.
   */
  private onMessage(message: Message): Promise<void> {
    if (message.channelId !== this.config.channelId) return Promise.resolve();
    return this.enqueue(async () => {
      if (this.gapAfter !== undefined) {
        await this.replaySafely(this.gapAfter.toString());
        // Trou toujours ouvert : ce message attend son tour. Refermé sans l'avoir traité (plus de
        // 100 messages depuis le trou, historique pas encore à jour) : il est livré ci-dessous.
        if (this.gapOpen()) return;
      }
      if (this.alreadyHandled(message.id)) return;
      const delivery = await this.deliver(message);
      if (delivery === 'sent' || delivery === 'partial') await this.markHandled(message.id);
      else if (delivery === 'failed') await this.openGap(message);
    });
  }

  /**
   * Premier échec total : l'état reste avant `message`, la suite passera par le rattrapage, et le
   * propriétaire reçoit un seul DM d'alerte (sans contenu) tant que le trou reste ouvert.
   */
  private async openGap(message: Message): Promise<void> {
    const id = BigInt(message.id);
    if (this.gapAfter !== undefined) {
      if (id <= this.gapAfter) this.gapAfter = id - 1n;
      return;
    }
    this.gapAfter = this.lastSaved !== undefined && this.lastSaved < id ? this.lastSaved : id - 1n;
    this.logger.warn(
      'transfert en échec, nouvel essai au prochain message du salon ou au démarrage',
      {
        messageId: message.id,
      },
    );
    try {
      await this.messenger.send(`${FAILED_MESSAGE_TEXT} : ${this.channelLink(message)}`);
    } catch (error) {
      this.logger.warn("échec du DM d'alerte", { code: errorCode(error) ?? 'inconnu' });
    }
  }

  private async catchUp(): Promise<void> {
    const after = await this.loadLastId();
    if (after === undefined) {
      try {
        await this.saveStartingPoint();
      } catch (error) {
        this.logger.error('échec du rattrapage', { code: errorCode(error) ?? 'inconnu' });
      }
    } else {
      await this.replaySafely(after);
    }
  }

  /** {@link replay} dont l'erreur est journalisée (code seulement) et non relancée. */
  private async replaySafely(after: string): Promise<void> {
    try {
      await this.replay(after);
    } catch (error) {
      this.logger.error('échec du rattrapage', { code: errorCode(error) ?? 'inconnu' });
    }
  }

  /** Premier démarrage : rien à rattraper, le dernier message existant devient le point de départ. */
  private async saveStartingPoint(): Promise<void> {
    const [latest] = newestFirst(await this.history.fetch({ limit: 1 }));
    if (latest === undefined) {
      // Salon vide : l'instant présent sert de point de départ, pour rattraper ce qui arrivera
      // pendant une coupure avant le premier message.
      const now = SnowflakeUtil.generate().toString();
      await this.save(now);
      this.logger.info('salon de contact vide, point de départ : maintenant', { messageId: now });
      return;
    }
    // lastHandled n'avance pas : un message reçu en direct pendant ce fetch reste à transférer.
    await this.save(latest.id);
    this.logger.info('point de départ du rattrapage enregistré', { messageId: latest.id });
  }

  private async replay(after: string): Promise<void> {
    const page = await this.history.fetch({ after, limit: CATCH_UP_LIMIT });
    const oldestFirst = newestFirst(page).reverse();
    const missed = oldestFirst.filter(
      (m) => BigInt(m.id) > BigInt(after) && !this.alreadyHandled(m.id),
    );
    let relayed = 0;
    for (const message of missed) {
      if (this.stopped) return;
      const delivery = await this.deliver(message);
      if (delivery === 'failed') {
        await this.openGap(message);
        return;
      }
      if (delivery !== 'ignored') relayed++;
      await this.markHandled(message.id);
      if (this.gapAfter !== undefined) this.gapAfter = BigInt(message.id);
    }
    if (this.gapAfter !== undefined) {
      this.gapAfter = undefined;
      this.logger.info('trou refermé');
    }
    this.logger.info('rattrapage terminé', { messages: relayed });

    const last = oldestFirst.at(-1);
    if (page.length < CATCH_UP_LIMIT || last === undefined || this.stopped) return;
    const more = await this.history.fetch({ after: last.id, limit: 1 });
    if (more.length === 0) return;
    try {
      await this.messenger.send(`${MORE_MESSAGES_TEXT} : ${this.channelLink(last)}`);
    } catch (error) {
      this.logger.error('échec du DM « autres messages »', { code: errorCode(error) ?? 'inconnu' });
    }
  }

  /** Dernier id enregistré, ou `undefined` (premier démarrage, état illisible ou invalide). */
  private async loadLastId(): Promise<string | undefined> {
    let value: string | undefined;
    try {
      value = await this.state.get(LAST_CONTACT_MESSAGE_KEY);
    } catch (error) {
      this.logger.warn('état illisible, traité comme un premier démarrage', {
        code: errorCode(error) ?? 'inconnu',
      });
      return undefined;
    }
    if (value === undefined) return undefined;
    if (!SNOWFLAKE.test(value)) {
      this.logger.warn('id enregistré invalide, traité comme un premier démarrage');
      return undefined;
    }
    this.lastSaved = BigInt(value);
    return value;
  }

  /** Méthode et non test direct : replaySafely() a pu refermer le trou entre-temps. */
  private gapOpen(): boolean {
    return this.gapAfter !== undefined;
  }

  private channelLink(message: Message): string {
    return `https://discord.com/channels/${message.guildId ?? '@me'}/${this.config.channelId}`;
  }

  private alreadyHandled(id: string): boolean {
    return this.lastHandled !== undefined && BigInt(id) <= this.lastHandled;
  }

  private async markHandled(id: string): Promise<void> {
    const value = BigInt(id);
    if (this.lastHandled === undefined || value > this.lastHandled) this.lastHandled = value;
    await this.save(id);
  }

  /** Enregistre `id` s'il est plus récent que le dernier enregistré ; une erreur est journalisée. */
  private async save(id: string): Promise<void> {
    const value = BigInt(id);
    if (this.lastSaved !== undefined && value <= this.lastSaved) return;
    try {
      await this.state.set(LAST_CONTACT_MESSAGE_KEY, id);
      this.lastSaved = value;
    } catch (error) {
      this.logger.error("échec de l'enregistrement de l'état", {
        messageId: id,
        code: errorCode(error) ?? 'inconnu',
      });
    }
  }

  /** Exécute `task` après les précédentes ; une erreur n'arrête pas la file. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private accepts(message: Message): boolean {
    if (message.channelId !== this.config.channelId) return false;
    if (message.author.id === message.client.user.id) return false;
    if (message.webhookId === this.config.webhookId) return true;
    if (message.webhookId !== null && !this.warnedUnexpectedWebhook) {
      // Une seule fois, et ni le contenu ni l'id du webhook reçu.
      this.warnedUnexpectedWebhook = true;
      this.logger.warn("message d'un webhook inattendu dans le salon de contact", {
        messageId: message.id,
      });
    }
    return false;
  }
}

/** Messages triés du plus récent au plus ancien (snowflakes comparés en `BigInt`). */
function newestFirst(messages: readonly Message[]): Message[] {
  return [...messages].sort((a, b) => {
    const diff = BigInt(b.id) - BigInt(a.id);
    return diff > 0n ? 1 : diff < 0n ? -1 : 0;
  });
}
