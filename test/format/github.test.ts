import { describe, expect, it } from 'vitest';
import {
  formatGitHubRecap,
  formatGitHubUnavailable,
  NO_GITHUB_ACTIVITY,
} from '../../src/format/github.js';
import { escapeMarkdown } from '../../src/format/markdown.js';
import { splitMessage } from '../../src/format/split.js';
import type { GitHubEvent } from '../../src/services/GitHubClient.js';

const at = new Date('2026-12-25T12:00:00Z');

describe('formatGitHubRecap', () => {
  it('regroupe push, PR, issue et création par dépôt', () => {
    const events: GitHubEvent[] = [
      {
        kind: 'push',
        repo: 'octo/zeta',
        createdAt: at,
        branch: 'main',
        commits: { count: 4, messages: ['quatre', 'trois', 'deux'] },
      },
      {
        kind: 'pull_request',
        repo: 'octo/alpha',
        createdAt: at,
        action: 'merged',
        number: 12,
        title: 'Ajoute le cache',
        url: 'https://github.com/octo/alpha/pull/12',
      },
      {
        kind: 'issue',
        repo: 'octo/alpha',
        createdAt: at,
        action: 'opened',
        number: 3,
        title: 'Bug',
        url: 'https://github.com/octo/alpha/issues/3',
      },
      {
        kind: 'push',
        repo: 'octo/zeta',
        createdAt: at,
        branch: 'main',
        commits: { count: 1, messages: ['un'] },
      },
      { kind: 'create', repo: 'octo/zeta', createdAt: at, refType: 'branch', ref: 'dev' },
      { kind: 'create', repo: 'octo/alpha', createdAt: at, refType: 'repository', ref: undefined },
    ];

    expect(formatGitHubRecap(events)).toBe(
      [
        '**Récap GitHub des dernières 24 h**',
        '',
        '**octo/alpha**',
        '- PR fusionnée : [\\#12 Ajoute le cache](<https://github.com/octo/alpha/pull/12>)',
        '- Issue ouverte : [\\#3 Bug](<https://github.com/octo/alpha/issues/3>)',
        '- Nouveau dépôt',
        '',
        '**octo/zeta**',
        '- 5 commits',
        '  - quatre',
        '  - trois',
        '  - deux',
        '- Nouvelle branche : dev',
      ].join('\n'),
    );
  });

  it('donne la ligne courte quand le détail manque (push, PR sans titre)', () => {
    const text = formatGitHubRecap([
      { kind: 'push', repo: 'octo/a', createdAt: at, branch: 'main', commits: undefined },
      {
        kind: 'pull_request',
        repo: 'octo/a',
        createdAt: at,
        action: 'opened',
        number: 7,
        title: undefined,
        url: 'https://github.com/octo/a/pull/7',
      },
    ]);
    expect(text).toContain('- 1 push sans détail (main)');
    expect(text).toContain('- PR ouverte : [\\#7](<https://github.com/octo/a/pull/7>)');
  });

  it('branche supprimée : sa propre ligne, pas « push sans détail »', () => {
    const text = formatGitHubRecap([
      { kind: 'branch_deleted', repo: 'octo/a', createdAt: at, branch: 'old' },
      { kind: 'branch_deleted', repo: 'octo/a', createdAt: at, branch: 'old' },
    ]);
    expect(text).toBe(
      ['**Récap GitHub des dernières 24 h**', '', '**octo/a**', '- Branche supprimée : old'].join(
        '\n',
      ),
    );
    expect(text).not.toContain('push');
  });

  it('journée vide : message court', () => {
    expect(formatGitHubRecap([])).toBe(NO_GITHUB_ACTIVITY);
    expect(NO_GITHUB_ACTIVITY).toBe('Aucune activité GitHub sur les dernières 24 h.');
  });

  it('plus de 2000 caractères : le découpage donne des morceaux valides', () => {
    const events: GitHubEvent[] = Array.from({ length: 60 }, (_, i) => ({
      kind: 'issue',
      repo: `octo/depot-${String(i).padStart(2, '0')}`,
      createdAt: at,
      action: 'closed',
      number: i,
      title: 'Un titre assez long pour remplir le récap rapidement',
      url: `https://github.com/octo/depot/issues/${String(i)}`,
    }));
    const text = formatGitHubRecap(events);
    expect(text.length).toBeGreaterThan(2000);
    const chunks = splitMessage(text);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(2000);
  });

  it('neutralise la mise en forme Discord venue de GitHub', () => {
    expect(escapeMarkdown('**gras** [lien](x) `code`')).toBe(
      '\\*\\*gras\\*\\* \\[lien\\]\\(x\\) \\`code\\`',
    );
  });

  it('DM d’indisponibilité avec le code', () => {
    expect(formatGitHubUnavailable('401')).toBe('Récap GitHub indisponible (401)');
  });
});
