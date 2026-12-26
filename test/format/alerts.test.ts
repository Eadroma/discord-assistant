import { describe, expect, it } from 'vitest';
import { formatCiFailure, formatPrReady, MAX_LINE, safeLine } from '../../src/format/alerts.js';

const SHA = 'abcdef1'.padEnd(40, '0');

describe('formatCiFailure', () => {
  it('donne le dépôt, le workflow, le commit court, sa première ligne et le lien du run', () => {
    expect(
      formatCiFailure({
        repo: 'octo-user/projet',
        runId: 42,
        sha: SHA,
        message: 'fix: corrige le build\n\nDétails sur plusieurs lignes',
        workflow: 'CI',
      }),
    ).toBe(
      [
        '**CI en échec sur `main`** · `octo-user/projet`',
        'Workflow : CI',
        'Commit `abcdef1` : fix: corrige le build',
        '<https://github.com/octo-user/projet/actions/runs/42>',
      ].join('\n'),
    );
  });
});

describe('formatPrReady', () => {
  it('donne le dépôt, le numéro, le titre et le lien construit', () => {
    expect(formatPrReady({ repo: 'octo-user/projet', number: 7, title: 'Ajoute X' })).toBe(
      [
        '**PR prête** · `octo-user/projet` #7',
        'Ajoute X',
        '<https://github.com/octo-user/projet/pull/7>',
      ].join('\n'),
    );
  });

  it('neutralise un titre hostile', () => {
    const text = formatPrReady({
      repo: 'octo-user/projet',
      number: 7,
      title: '@everyone <@100000000000000001> [x](https://piege.test)\n**faux** HTTPS://autre.test',
    });
    const titleLine = text.split('\n')[1] ?? '';
    expect(text.split('\n')).toHaveLength(3);
    expect(titleLine).not.toMatch(/(^|[^\\])@everyone/);
    expect(titleLine).not.toContain('<@');
    expect(titleLine).not.toContain('](');
    expect(titleLine).not.toContain('**');
    expect(titleLine).not.toMatch(/https:\/\//i);
  });
});

describe('safeLine', () => {
  it('une seule ligne, sans contrôle ni bidi', () => {
    // Contrôle → espace ; bidi retiré sans espace.
    expect(safeLine('a\nb\r\nc\td\u0000e\u202ef\u2066g')).toBe('a b c d efg');
  });

  it(`coupe à ${String(MAX_LINE)} graphèmes sans casser un emoji`, () => {
    const long = '👍'.repeat(MAX_LINE + 5);
    const cut = safeLine(long);
    expect(Array.from(new Intl.Segmenter().segment(cut))).toHaveLength(MAX_LINE);
    expect(cut.endsWith('…')).toBe(true);
    expect(safeLine('x'.repeat(MAX_LINE))).toBe('x'.repeat(MAX_LINE));
  });

  it('remplace un texte vide', () => {
    expect(safeLine(' \n ')).toBe('(sans titre)');
  });
});
