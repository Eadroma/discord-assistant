/** Ce que la mise en forme lit d'un embed (l'`Embed` de discord.js le satisfait). */
export interface ContactEmbed {
  readonly title: string | null;
  readonly description: string | null;
  readonly fields: readonly { readonly name: string; readonly value: string }[];
}

/** Ce que la mise en forme lit d'un message (le `Message` de discord.js le satisfait). */
export interface ContactMessage {
  readonly content: string;
  readonly embeds: readonly ContactEmbed[];
  readonly url: string;
  readonly createdAt: Date;
}

export const CONTACT_HEADER = 'Nouveau message de contact';

/**
 * Texte du DM pour un message de contact : en-tête daté dans `timezone`, contenu, texte des embeds
 * (titre, description, champs), lien vers le message. Renvoie `undefined` si le message n'a ni
 * contenu ni texte d'embed (intent Message Content absent, par exemple) : on n'envoie pas de DM vide.
 * `@everyone` et `@here` sont neutralisés par une espace sans chasse, en plus de `allowedMentions`.
 */
export function formatContactMessage(
  message: ContactMessage,
  timezone: string,
): string | undefined {
  const body = [message.content, ...message.embeds.map(formatEmbed)]
    .map((part) => part.trim())
    .filter((part) => part !== '');
  if (body.length === 0) return undefined;

  const when = new Intl.DateTimeFormat('fr-FR', {
    timeZone: timezone,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(message.createdAt);
  return [`**${CONTACT_HEADER}** · ${when}`, ...body, message.url]
    .map(neutralizeMentions)
    .join('\n\n');
}

function formatEmbed(embed: ContactEmbed): string {
  const lines: string[] = [];
  if (embed.title?.trim()) lines.push(`**${embed.title.trim()}**`);
  if (embed.description?.trim()) lines.push(embed.description.trim());
  for (const field of embed.fields) {
    const name = field.name.trim();
    const value = field.value.trim();
    if (name === '' && value === '') continue;
    lines.push(name === '' ? value : `${name} : ${value}`);
  }
  return lines.join('\n');
}

function neutralizeMentions(text: string): string {
  return text.replace(/@(everyone|here)\b/g, '@\u200b$1');
}
