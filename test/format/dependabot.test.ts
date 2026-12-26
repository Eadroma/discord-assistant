import { describe, expect, it } from 'vitest';
import {
  formatDependabotAlerts,
  formatDependabotUnavailable,
  sortAlerts,
} from '../../src/format/dependabot.js';
import { fakeAlert } from '../doubles/FakeDependabotClient.js';

describe('format/dependabot', () => {
  it('trie critique, haute, moyenne, basse, inconnue, puis par dépôt et numéro', () => {
    const sorted = sortAlerts([
      fakeAlert({ number: 1, severity: 'low' }),
      fakeAlert({ number: 2, severity: 'unknown' }),
      fakeAlert({ number: 4, severity: 'critical', repo: 'octo/b' }),
      fakeAlert({ number: 3, severity: 'critical', repo: 'octo/a' }),
      fakeAlert({ number: 5, severity: 'medium' }),
      fakeAlert({ number: 6, severity: 'high' }),
    ]);
    expect(sorted.map((a) => a.number)).toEqual([3, 4, 6, 5, 1, 2]);
  });

  it('une ligne par alerte, critique en premier, lien entre chevrons', () => {
    const text = formatDependabotAlerts([
      fakeAlert({ number: 7, severity: 'high', package: 'lodash', summary: 'Prototype pollution' }),
      fakeAlert({ number: 8, severity: 'critical', package: 'minimist', summary: undefined }),
    ]);
    expect(text.split('\n')).toEqual([
      '**Nouvelles alertes Dependabot (2)**',
      '- **Critique** · octo/demo \\#8 · minimist <https://github.com/octo/demo/security/dependabot/8>',
      '- **Haute** · octo/demo \\#7 · lodash : Prototype pollution <https://github.com/octo/demo/security/dependabot/7>',
    ]);
  });

  it('échappe le texte venu de GitHub et le garde sur une ligne', () => {
    const text = formatDependabotAlerts([
      fakeAlert({
        number: 1,
        repo: 'octo/__x__',
        package: '@everyone`pkg`',
        summary: '**gras** [lien](https://evil.example)\n# titre <@123>',
      }),
    ]);
    expect(text.split('\n')).toHaveLength(2);
    expect(text).toContain('octo/\\_\\_x\\_\\_');
    expect(text).toContain('\\@everyone\\`pkg\\`');
    expect(text).toContain(
      '\\*\\*gras\\*\\* \\[lien\\]\\(https:\u200b//evil.example\\) \\# titre \\<\\@123\\>',
    );
  });

  it('coupe « :// » dans le texte par une espace sans chasse : aucun lien cliquable', () => {
    const text = formatDependabotAlerts([
      fakeAlert({ number: 1, summary: 'voir https://evil.example/x', package: 'a://b' }),
    ]);
    const firstLine = text.split('\n')[1] ?? '';
    const beforeUrl = firstLine.slice(0, firstLine.lastIndexOf(' <'));
    expect(beforeUrl).not.toContain('://');
    expect(beforeUrl).toContain('https:\u200b//evil.example/x');
    expect(beforeUrl).toContain('a:\u200b//b');
  });

  it('tronque un résumé trop long', () => {
    const text = formatDependabotAlerts([fakeAlert({ number: 1, summary: 'a'.repeat(400) })]);
    expect(text).toContain(`${'a'.repeat(149)}…`);
    expect(text).not.toContain('a'.repeat(150));
  });

  it('message d’indisponibilité avec le seul code', () => {
    expect(formatDependabotUnavailable('500')).toBe('Alertes Dependabot indisponibles (500)');
  });
});
