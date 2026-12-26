import { describe, expect, it } from 'vitest';
import {
  formatCiFailure,
  formatPrGreen,
  MAX_LINE,
  PR_GREEN_LABEL,
  safeLine,
} from '../../src/format/alerts.js';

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

describe('formatCiFailure : message de commit', () => {
  it('affiche la première ligne non vide', () => {
    const text = formatCiFailure({
      repo: 'octo-user/projet',
      runId: 42,
      sha: SHA,
      message: '\n  \r\nfix: vraie première ligne\nsuite',
      workflow: 'CI',
    });
    expect(text).toContain('Commit `abcdef1` : fix: vraie première ligne');
  });

  it('message vide : « (sans titre) »', () => {
    const text = formatCiFailure({
      repo: 'o/r',
      runId: 1,
      sha: SHA,
      message: '\n\n',
      workflow: '',
    });
    expect(text).toContain('Commit `abcdef1` : (sans titre)');
  });
});

describe('formatPrGreen', () => {
  it('donne le dépôt, le numéro, le titre et le lien construit', () => {
    expect(formatPrGreen({ repo: 'octo-user/projet', number: 7, title: 'Ajoute X' })).toBe(
      [
        '**CI verte · aucun changement demandé sur GitHub** · `octo-user/projet` #7',
        'Ajoute X',
        '<https://github.com/octo-user/projet/pull/7>',
      ].join('\n'),
    );
  });

  it('libellé exact décidé par le Product Owner, sans « prête », « fusionnable » ni « ready »', () => {
    expect(PR_GREEN_LABEL).toBe('CI verte · aucun changement demandé sur GitHub');
    const text = formatPrGreen({ repo: 'octo-user/projet', number: 7, title: 'Titre' });
    expect(text.split('\n')[0]).toBe(
      '**CI verte · aucun changement demandé sur GitHub** · `octo-user/projet` #7',
    );
    expect(text).not.toMatch(/prête|fusionnable|ready/i);
  });

  it('neutralise un titre hostile', () => {
    const text = formatPrGreen({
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
