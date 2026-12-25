import { describe, expect, it } from 'vitest';
import { DISCORD_MESSAGE_LIMIT, splitMessage } from '../../src/format/split.js';

describe('splitMessage', () => {
  it('renvoie le texte tel quel sous la limite, et rien pour une chaîne vide', () => {
    expect(splitMessage('bonjour')).toEqual(['bonjour']);
    expect(splitMessage('x'.repeat(DISCORD_MESSAGE_LIMIT))).toHaveLength(1);
    expect(splitMessage('')).toEqual([]);
  });

  it('découpe 4500 caractères en lignes, aux retours à la ligne, sans rien perdre', () => {
    // 100 lignes de 45 caractères (retour à la ligne compris).
    const text = Array.from(
      { length: 100 },
      (_, i) => `ligne ${String(i).padStart(2, '0')} `.padEnd(44, '.') + '\n',
    ).join('');
    expect(text).toHaveLength(4500);

    const chunks = splitMessage(text);
    expect(chunks).toHaveLength(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.endsWith('\n')).toBe(false);
    expect(chunks.join('\n')).toBe(text);
  });

  it('coupe une ligne sans retour aux espaces, puis en dur si aucun espace', () => {
    const words = 'mot '.repeat(1200).trimEnd(); // 4799 caractères, aucun \n
    const byWords = splitMessage(words);
    for (const chunk of byWords) expect(chunk.length).toBeLessThanOrEqual(DISCORD_MESSAGE_LIMIT);
    expect(byWords.join(' ')).toBe(words);

    const solid = 'a'.repeat(4500);
    expect(splitMessage(solid).map((c) => c.length)).toEqual([2000, 2000, 500]);
  });

  it('ne coupe jamais un emoji en deux à la limite', () => {
    // L'emoji (2 unités UTF-16) commence à l'index 1999 : il chevauche la limite.
    const text = 'a'.repeat(1999) + '😀' + 'b'.repeat(10);
    const chunks = splitMessage(text);
    expect(chunks).toEqual(['a'.repeat(1999), '😀' + 'b'.repeat(10)]);
  });

  it('ne coupe pas un emoji composé (séquence ZWJ) à la limite', () => {
    const family = '👨‍👩‍👧'; // 8 unités UTF-16
    const text = 'a'.repeat(1995) + family + 'b';
    const chunks = splitMessage(text);
    expect(chunks).toEqual(['a'.repeat(1995), family + 'b']);
  });

  it('texte terminé par des retours à la ligne : aucun morceau vide', () => {
    expect(splitMessage('a'.repeat(10) + '\n\n', 10)).toEqual(['a'.repeat(10)]);
    expect(splitMessage('a'.repeat(10) + '\n\n\n\n', 10)).toEqual(['a'.repeat(10)]);
  });

  it('espaces seuls : rien à envoyer', () => {
    expect(splitMessage('   ')).toEqual([]);
    expect(splitMessage(' \n\t\n ')).toEqual([]);
    expect(splitMessage(' '.repeat(4500))).toEqual([]);
  });

  it('respecte une limite personnalisée', () => {
    expect(splitMessage('aa bb cc', 5)).toEqual(['aa bb', 'cc']);
  });
});
