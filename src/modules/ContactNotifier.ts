import type { Message } from 'discord.js';
import type { ContactConfig } from '../config.js';
import type { Logger } from '../core/Logger.js';
import type { Module, ModuleEvents } from '../core/Module.js';
import { formatContactMessage } from '../format/contact.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';

export interface ContactNotifierDeps {
  readonly messenger: OwnerMessenger;
  readonly config: ContactConfig;
  /** Fuseau IANA de l'heure affichée dans le DM (`TZ`). */
  readonly timezone: string;
  readonly logger: Logger;
}

/**
 * Transfère en DM au propriétaire chaque message du salon de contact posté par le webhook du
 * formulaire. Seul l'id d'un message est journalisé : jamais son contenu, son auteur ni ses embeds.
 */
export class ContactNotifier implements Module {
  public readonly name = 'contact';
  public readonly events: Partial<ModuleEvents> = {
    messageCreate: (message) => this.relay(message).then(() => undefined),
  };

  private readonly messenger: OwnerMessenger;
  private readonly config: ContactConfig;
  private readonly timezone: string;
  private readonly logger: Logger;
  private warnedEmpty = false;

  public constructor(deps: ContactNotifierDeps) {
    this.messenger = deps.messenger;
    this.config = deps.config;
    this.timezone = deps.timezone;
    this.logger = deps.logger;
  }

  /**
   * Transfère `message` s'il vient du webhook attendu dans le salon de contact ; ignore tout autre
   * message sans rien journaliser. Renvoie `true` si le DM est parti. Une erreur d'envoi est
   * journalisée (id et code) et n'est pas relancée.
   */
  public async relay(message: Message): Promise<boolean> {
    if (!this.accepts(message)) return false;

    const text = formatContactMessage(message, this.timezone);
    if (text === undefined) {
      if (!this.warnedEmpty) {
        this.warnedEmpty = true;
        this.logger.warn('message de contact vide, intent Message Content activé ?', {
          messageId: message.id,
        });
      }
      return false;
    }

    try {
      await this.messenger.send(text);
      return true;
    } catch (error) {
      this.logger.error('échec du DM de contact', {
        messageId: message.id,
        code: errorCode(error),
      });
      return false;
    }
  }

  private accepts(message: Message): boolean {
    if (message.channelId !== this.config.channelId) return false;
    if (message.author.id === message.client.user.id) return false;
    return message.webhookId === this.config.webhookId;
  }
}

/** Code d'une erreur (`DiscordAPIError.code`, `errno` Node…), sans son message ni la requête. */
function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const { code } = error;
    if (typeof code === 'number' || typeof code === 'string') return String(code);
  }
  return 'inconnu';
}
