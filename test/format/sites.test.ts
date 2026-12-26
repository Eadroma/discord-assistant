import { describe, expect, it } from 'vitest';
import {
  formatDuration,
  formatSiteDown,
  formatSiteRecovered,
  safeName,
} from '../../src/format/sites.js';

const SITE = { name: 'Démo A', host: 'demo-a.eadroma.dev' };

describe('formatDuration', () => {
  it.each([
    [0, "moins d'une minute"],
    [59_000, "moins d'une minute"],
    [60_000, '1 min'],
    [65 * 60_000, '1 h 05 min'],
    [27 * 3_600_000, '1 j 3 h'],
    [48 * 3_600_000, '2 j'],
  ])('%i ms → %s', (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe('DM de site', () => {
  it('« en panne » donne le nom, l’hôte en code et l’heure du premier échec', () => {
    const text = formatSiteDown(SITE, new Date('2026-01-01T08:00:00Z'), 'Europe/Paris');
    expect(text).toBe(
      '**Site en panne** : Démo A (`demo-a.eadroma.dev`)\nPremier échec : 01/01/2026 09:00',
    );
  });

  it('« rétabli » donne la durée', () => {
    expect(formatSiteRecovered(SITE, 10 * 60_000)).toBe(
      '**Site rétabli** : Démo A (`demo-a.eadroma.dev`)\nDurée de la panne : 10 min',
    );
  });

  it('échappe le nom : ni mention, ni lien, ni mise en forme', () => {
    const name = safeName('@everyone <@123> [x](https://piege.test) **gras** https://piege.test');
    expect(name).not.toMatch(/(^|[^\\])@everyone/);
    expect(name).not.toContain('<@');
    expect(name).not.toContain('](');
    expect(name).not.toContain('**');
    expect(name).not.toContain('https://');
    expect(safeName('a\nb\u0000c')).toBe('a b c');
  });
});
