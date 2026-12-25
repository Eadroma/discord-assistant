import type { Message } from 'discord.js';
import type { ContactConfig } from '../config.js';
import type { Logger } from '../core/Logger.js';
import type { Module, ModuleEvents } from '../core/Module.js';
import { formatContactMessage } from '../format/contact.js';
import { splitMessage } from '../format/split.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { StateStore } from '../services/StateStore.js';

/** Clé de `state.json` : id du dernier message du salon de contact traité. */
export const LAST_CONTACT_MESSAGE_KEY = 'lastContactMessageId';
/** Messages rattrapés au plus après une coupure (une page de l'API Discord). */
export const CATCH_UP_LIMIT = 100;
export const MORE_MESSAGES_TEXT = "… et d'autres messages, voir le salon";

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
 * `failed` (aucun), `empty` (rien à envoyer : intent Message Content absent ?), `ignored` (filtré).
 */
type Delivery = 'sent' | 'partial' | 'failed' | 'empty' | 'ignored';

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
}

/**
 * Transfère en DM au propriétaire chaque message du salon de contact posté par le webhook du
 * formulaire. Seul l'id d'un message est journalisé : jamais son contenu, son auteur ni ses embeds.
 *
 * Rattrapage : à `ready`, les messages postérieurs au dernier id enregistré sont transférés du plus
 * ancien au plus récent (au plus {@link CATCH_UP_LIMIT}). Rattrapage et messages en direct passent
 * l'un après l'autre par une file ; un message déjà traité (snowflake ≤ au dernier traité, comparé en
 * `BigInt`) n'est pas renvoyé. Un message dont le premier morceau est parti est marqué traité ; un
 * échec total le laisse à renvoyer.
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
  private warnedEmpty = false;
  private warnedUnexpectedWebhook = false;
  /** Dernier message traité par ce processus (rattrapage ou direct). */
  private lastHandled: bigint | undefined;
  /** Dernier id écrit dans l'état (jamais reculé). */
  private lastSaved: bigint | undefined;
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;

  public constructor(deps: ContactNotifierDeps) {
    this.messenger = deps.messenger;
    this.config = deps.config;
    this.timezone = deps.timezone;
    this.logger = deps.logger;
    this.state = deps.state;
    this.history = deps.history;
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

    const text = formatContactMessage(message, this.timezone);
    if (text === undefined) {
      if (!this.warnedEmpty) {
        this.warnedEmpty = true;
        this.logger.warn('message de contact vide, intent Message Content activé ?', {
          messageId: message.id,
        });
      }
      return 'empty';
    }

    // Morceau par morceau (chacun ≤ 2000, donc non redécoupé) pour savoir si le premier est parti.
    let sent = 0;
    try {
      for (const chunk of splitMessage(text)) {
        await this.messenger.send(chunk);
        sent++;
      }
      return 'sent';
    } catch (error) {
      this.logger.error('échec du DM de contact', {
        messageId: message.id,
        code: errorCode(error),
      });
      return sent > 0 ? 'partial' : 'failed';
    }
  }

  /** Message en direct : file d'attente derrière un rattrapage en cours, sans doublon. */
  private onMessage(message: Message): Promise<void> {
    if (message.channelId !== this.config.channelId) return Promise.resolve();
    return this.enqueue(async () => {
      if (this.alreadyHandled(message.id)) return;
      const delivery = await this.deliver(message);
      if (delivery === 'sent' || delivery === 'partial') await this.markHandled(message.id);
    });
  }

  private async catchUp(): Promise<void> {
    const after = await this.loadLastId();
    try {
      if (after === undefined) await this.saveStartingPoint();
      else await this.replay(after);
    } catch (error) {
      this.logger.error('échec du rattrapage', { code: errorCode(error) });
    }
  }

  /** Premier démarrage : rien à rattraper, le dernier message existant devient le point de départ. */
  private async saveStartingPoint(): Promise<void> {
    const [latest] = newestFirst(await this.history.fetch({ limit: 1 }));
    if (latest === undefined) {
      this.logger.info('salon de contact vide, aucun point de départ');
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
      if (delivery === 'failed' || delivery === 'empty') {
        this.logger.warn('rattrapage interrompu, message à renvoyer au prochain démarrage', {
          messageId: message.id,
        });
        return;
      }
      if (delivery !== 'ignored') relayed++;
      await this.markHandled(message.id);
    }
    this.logger.info('rattrapage terminé', { messages: relayed });

    const last = oldestFirst.at(-1);
    if (page.length < CATCH_UP_LIMIT || last === undefined || this.stopped) return;
    const more = await this.history.fetch({ after: last.id, limit: 1 });
    if (more.length === 0) return;
    const link = `https://discord.com/channels/${last.guildId ?? '@me'}/${this.config.channelId}`;
    try {
      await this.messenger.send(`${MORE_MESSAGES_TEXT} : ${link}`);
    } catch (error) {
      this.logger.error('échec du DM « autres messages »', { code: errorCode(error) });
    }
  }

  /** Dernier id enregistré, ou `undefined` (premier démarrage, état illisible ou invalide). */
  private async loadLastId(): Promise<string | undefined> {
    let value: string | undefined;
    try {
      value = await this.state.get(LAST_CONTACT_MESSAGE_KEY);
    } catch (error) {
      this.logger.warn('état illisible, traité comme un premier démarrage', {
        code: errorCode(error),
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
        code: errorCode(error),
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

/** Code d'une erreur (`DiscordAPIError.code`, `errno` Node…), sans son message ni la requête. */
function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'number' || typeof code === 'string') return String(code);
  }
  return 'inconnu';
}
