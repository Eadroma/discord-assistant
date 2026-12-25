/** Taille maximale d'un message Discord. */
export const DISCORD_MESSAGE_LIMIT = 2000;

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * Découpe `text` en morceaux d'au plus `limit` unités UTF-16 (la mesure de `String.length`).
 * Coupe de préférence au dernier retour à la ligne, sinon au dernier espace (le séparateur est
 * retiré), sinon à la dernière limite de graphème : un emoji n'est jamais coupé en deux.
 * Les morceaux vides ou faits seulement d'espaces sont écartés (Discord les refuse, code 50006).
 */
export function splitMessage(text: string, limit: number = DISCORD_MESSAGE_LIMIT): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new RangeError('limit doit être un entier ≥ 2');
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit + 1);
    const newline = window.lastIndexOf('\n');
    const cut = newline > 0 ? newline : window.lastIndexOf(' ');
    if (cut > 0) {
      chunks.push(rest.slice(0, cut));
      rest = rest.slice(cut + 1);
    } else {
      const end = hardCut(rest, limit);
      chunks.push(rest.slice(0, end));
      rest = rest.slice(end);
    }
  }
  chunks.push(rest);
  return chunks.filter((chunk) => chunk.trim() !== '');
}

/** Plus grande limite de graphème ≤ `limit` ; à défaut (graphème géant), limite de point de code. */
function hardCut(text: string, limit: number): number {
  let end = 0;
  for (const { index, segment } of graphemes.segment(text.slice(0, limit + 64))) {
    if (index + segment.length > limit) break;
    end = index + segment.length;
  }
  if (end > 0) return end;
  const code = text.charCodeAt(limit - 1);
  const isHighSurrogate = code >= 0xd800 && code <= 0xdbff;
  return isHighSurrogate ? limit - 1 : limit;
}
