/**
 * Neutralise la mise en forme Discord dans un texte venu de l'extérieur (titres, lieux, messages) :
 * gras, italique, barré, code, spoiler, liens, titres, listes, mentions (`@`) et chevrons.
 */
export function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_~`|[\]()<>#@-]/g, '\\$&');
}
