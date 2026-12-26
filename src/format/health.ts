import type { IncompleteSection } from '../config.js';
import type { DisabledModule } from '../core/Bot.js';

export const HEALTH_HEADER = 'Modules désactivés au démarrage';

/**
 * Texte du DM de santé : une ligne par module désactivé (config incomplète, puis échec de
 * `start()`). Renvoie `undefined` si aucun module n'est désactivé : pas de DM.
 * Ne contient que des noms de modules, des noms de variables et des codes au format `SAFE_CODE`
 * (`errorCode`, sans espace ni accent grave) : rien qui vienne d'un message d'erreur ou d'une valeur.
 */
export function formatHealthReport(
  incomplete: readonly IncompleteSection[],
  disabled: readonly DisabledModule[],
): string | undefined {
  const lines = [
    ...incomplete.map(
      (section) =>
        `- ${code(section.module)} : configuration incomplète, manque ${section.missing.map(code).join(', ')}`,
    ),
    ...disabled.map(
      (module) => `- ${code(module.name)} : échec du démarrage (${code(module.code)})`,
    ),
  ];
  if (lines.length === 0) return undefined;
  return [`**${HEALTH_HEADER}**`, ...lines].join('\n');
}

/** En code inline : `_` et `*` des noms de variables ne deviennent pas de la mise en forme. */
function code(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``;
}
