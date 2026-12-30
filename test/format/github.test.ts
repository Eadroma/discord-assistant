import { describe, expect, it } from 'vitest';
import {
  EMBED_LIMITS,
  formatGitHubRecapEmbed,
  formatGitHubUnavailable,
  NO_GITHUB_ACTIVITY,
  RECAP_COLOR,
  type MergedPullRequest,
  type RecapMessage,
} from '../../src/format/github.js';
import { escapeMarkdown } from '../../src/format/markdown.js';
import type { GitHubEvent } from '../../src/services/GitHubClient.js';
import type { OthersActivity, OthersIssue } from '../../src/services/RepoActivityClient.js';

const at = new Date('2026-12-25T12:00:00Z');
const NONE: OthersActivity = { issues: [], stars: [], forks: [] };

function othersIssue(fields: Partial<OthersIssue> & { number: number }): OthersIssue {
  return {
    kind: 'issue',
    repo: 'octo/demo',
    title: 'Un titre',
    author: 'visiteuse',
    url: `https://github.com/octo/demo/issues/${String(fields.number)}`,
    createdAt: at,
    ...fields,
  };
}

function recap(
  events: readonly GitHubEvent[],
  others?: OthersActivity,
  merged?: readonly MergedPullRequest[],
): RecapMessage {
  const message = formatGitHubRecapEmbed(events, others, merged);
  if (message === undefined) throw new Error('récap vide');
  return message;
}

/** Valeur du champ `name`. */
function value(message: RecapMessage, name: string): string | undefined {
  return message.embed.fields.find((f) => f.name === name)?.value;
}

function embedLength(message: RecapMessage): number {
  return message.embed.fields.reduce(
    (sum, f) => sum + f.name.length + f.value.length,
    message.embed.title.length,
  );
}

function issueEvent(repo: string, number: number, title = 'Bug'): GitHubEvent {
  return {
    kind: 'issue',
    repo,
    createdAt: at,
    action: 'closed',
    number,
    title,
    url: `https://github.com/${repo}/issues/${String(number)}`,
  };
}

describe('formatGitHubRecapEmbed', () => {
  it('un message : ligne de résumé, puis un champ par dépôt dans l’ordre alphabétique', () => {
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

    expect(recap(events)).toEqual({
      content: 'Récap GitHub : 5 commits, 1 PR fusionnée sur 2 dépôts',
      embed: {
        title: 'Récap GitHub des dernières 24 h',
        color: 0x5865f2,
        fields: [
          {
            name: 'octo/alpha',
            value: [
              '- PR fusionnée : [\\#12 Ajoute le cache](https://github.com/octo/alpha/pull/12)',
              '- Issue ouverte : [\\#3 Bug](https://github.com/octo/alpha/issues/3)',
              '- Nouveau dépôt',
            ].join('\n'),
          },
          {
            name: 'octo/zeta',
            value: [
              '- 5 commits',
              '  - quatre',
              '  - trois',
              '  - deux',
              '- Nouvelle branche : dev',
            ].join('\n'),
          },
        ],
      },
    });
    expect(RECAP_COLOR).toBe(0x5865f2);
  });

  it('donne la ligne courte quand le détail manque (push, PR sans titre)', () => {
    const message = recap([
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
    expect(message.content).toBe('Récap GitHub : activité sur 1 dépôt');
    expect(value(message, 'octo/a')).toBe(
      [
        '- 1 push sans détail (main)',
        '- PR ouverte : [\\#7](https://github.com/octo/a/pull/7)',
      ].join('\n'),
    );
  });

  it('branche supprimée : sa propre ligne, pas « push sans détail »', () => {
    const message = recap([
      { kind: 'branch_deleted', repo: 'octo/a', createdAt: at, branch: 'old' },
      { kind: 'branch_deleted', repo: 'octo/a', createdAt: at, branch: 'old' },
    ]);
    expect(value(message, 'octo/a')).toBe('- Branche supprimée : old');
  });

  it('journée vide : undefined, l’appelant envoie la ligne courte', () => {
    expect(formatGitHubRecapEmbed([])).toBeUndefined();
    expect(formatGitHubRecapEmbed([], NONE)).toBeUndefined();
    expect(NO_GITHUB_ACTIVITY).toBe('Aucune activité GitHub sur les dernières 24 h.');
  });

  it('DM d’indisponibilité avec le code', () => {
    expect(formatGitHubUnavailable('401')).toBe('Récap GitHub indisponible (401)');
  });

  it('neutralise la mise en forme Discord venue de GitHub', () => {
    expect(escapeMarkdown('**gras** [lien](x) `code`')).toBe(
      '\\*\\*gras\\*\\* \\[lien\\]\\(x\\) \\`code\\`',
    );
  });
});

describe('formatGitHubRecapEmbed : activité des autres', () => {
  it('« À regarder » en premier, « Étoiles et forks » en dernier, regroupés par dépôt', () => {
    const message = recap(
      [{ kind: 'create', repo: 'octo/a', createdAt: at, refType: 'repository', ref: undefined }],
      {
        issues: [
          othersIssue({ number: 3 }),
          othersIssue({
            number: 4,
            kind: 'pull_request',
            author: 'contrib',
            url: 'https://github.com/octo/demo/pull/4',
          }),
        ],
        stars: [
          { repo: 'octo/demo', user: 'etoile', at },
          { repo: 'octo/demo', user: 'autre', at },
          { repo: 'octo/a', user: 'x', at },
        ],
        forks: [{ repo: 'octo/demo', user: 'fourchette', at }],
      },
    );
    expect(message.content).toBe(
      'Récap GitHub : activité sur 1 dépôt · 2 à regarder · 3 étoiles · 1 fork',
    );
    expect(message.embed.fields.map((f) => f.name)).toEqual([
      'À regarder',
      'octo/a',
      'Étoiles et forks',
    ]);
    expect(value(message, 'À regarder')).toBe(
      [
        '- Issue de visiteuse sur octo/demo : [\\#3 Un titre](https://github.com/octo/demo/issues/3)',
        '- PR de contrib sur octo/demo : [\\#4 Un titre](https://github.com/octo/demo/pull/4)',
      ].join('\n'),
    );
    // Sans les comptes : des chiffres par dépôt.
    expect(value(message, 'Étoiles et forks')).toBe(
      ['- octo/a : 1 étoile', '- octo/demo : 2 étoiles, 1 fork'].join('\n'),
    );
  });

  it('seulement les autres : pas de champ de dépôt, résumé sans « activité »', () => {
    const message = recap([], { ...NONE, forks: [{ repo: 'octo/demo', user: 'f', at }] });
    expect(message.content).toBe('Récap GitHub : 1 fork');
    expect(message.embed.fields.map((f) => f.name)).toEqual(['Étoiles et forks']);
  });

  it('coupe « :// » dans le titre d’un lien par une espace sans chasse', () => {
    const text = value(
      recap([], {
        ...NONE,
        issues: [othersIssue({ number: 9, title: 'voir https://evil.example/x' })],
      }),
      'À regarder',
    );
    expect(text).toContain(
      '[\\#9 voir https:\u200b//evil.example/x](https://github.com/octo/demo/issues/9)',
    );
    expect(text?.slice(0, text.indexOf('](https'))).not.toContain('://');
  });

  it('échappe titre, login et dépôt (`*`, `@everyone`, `[x](…)`)', () => {
    const message = recap([], {
      ...NONE,
      issues: [
        othersIssue({ number: 1, title: '**urgent** @everyone [x](https://evil)', author: 'a_b' }),
      ],
      stars: [{ repo: 'octo/de_mo', user: '@everyone', at }],
    });
    const all = JSON.stringify(message);
    expect(value(message, 'À regarder')).toContain(
      '\\*\\*urgent\\*\\* \\@everyone \\[x\\]\\(https:\u200b//evil\\)',
    );
    expect(value(message, 'À regarder')).toContain('Issue de a\\_b');
    expect(value(message, 'Étoiles et forks')).toBe('- octo/de\\_mo : 1 étoile');
    expect(all).not.toContain('@everyone"');
    expect(all).not.toMatch(/[^\\]@everyone/);
  });
});

describe('formatGitHubRecapEmbed : limites Discord', () => {
  it('30 dépôts : 25 champs au plus, le dernier résume les dépôts restants', () => {
    const events = Array.from({ length: 30 }, (_, i) =>
      issueEvent(`octo/depot-${String(i).padStart(2, '0')}`, i),
    );
    const message = recap(events, {
      ...NONE,
      issues: [othersIssue({ number: 1 })],
      stars: [{ repo: 'octo/demo', user: 'x', at }],
    });
    const names = message.embed.fields.map((f) => f.name);
    expect(names).toHaveLength(EMBED_LIMITS.fields);
    expect(names[0]).toBe('À regarder');
    expect(names.at(-2)).toBe('Autres dépôts');
    expect(names.at(-1)).toBe('Étoiles et forks');
    expect(value(message, 'Autres dépôts')).toBe('8 dépôts de plus');
  });

  it('un dépôt avec 200 PR : valeur sous 1024, lignes entières, puis « … et N autres »', () => {
    const events = Array.from({ length: 200 }, (_, i) => issueEvent('octo/a', i, 'Titre moyen'));
    const text = value(recap(events), 'octo/a') ?? '';
    expect(text.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue);
    const lines = text.split('\n');
    expect(lines.at(-1)).toMatch(/^… et \d+ autres$/);
    for (const line of lines.slice(0, -1))
      expect(line).toMatch(/\]\(https:\/\/github\.com\/[^)]+\)$/);
  });

  it('longs titres sur 24 dépôts : 6000 caractères au plus au total', () => {
    const long = 'x'.repeat(115);
    const events = Array.from({ length: 24 }, (_, d) =>
      Array.from({ length: 8 }, (_, i) =>
        issueEvent(`octo/depot-${String(d).padStart(2, '0')}`, i, long),
      ),
    ).flat();
    const message = recap(events);
    expect(embedLength(message)).toBeLessThanOrEqual(EMBED_LIMITS.total);
    expect(message.embed.fields.length).toBeLessThanOrEqual(EMBED_LIMITS.fields);
    expect(value(message, 'Autres dépôts')).toMatch(/^\d+ dépôts? de plus$/);
    for (const f of message.embed.fields) {
      expect(f.value.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue);
      expect(f.name.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldName);
    }
  });

  it('coupe un nom de dépôt de plus de 256 caractères sans laisser de « \\ » isolé', () => {
    // « octo/x » puis des « \\- » : la coupe à 255 tombe juste après un « \\ ».
    const repo = `octo/x${'-'.repeat(200)}`;
    const name = recap([issueEvent(repo, 1)]).embed.fields[0]?.name ?? '';
    expect(name.length).toBeLessThanOrEqual(EMBED_LIMITS.fieldName);
    expect(name.endsWith('…')).toBe(true);
    expect(name).not.toMatch(/(^|[^\\])(\\\\)*\\…$/);
  });

  it('compte le titre dans les 6000 caractères, au caractère près', () => {
    // Cinq dépôts pleins, puis un sixième de longueur variable : un des cas tombe à moins de la
    // longueur du titre sous 6000, là où l'oubli du titre ferait dépasser la limite.
    const full = Array.from({ length: 5 }, (_, d) =>
      Array.from({ length: 30 }, (_, i) => issueEvent(`octo/d${String(d)}`, i, 'y'.repeat(60))),
    ).flat();
    // Huit lignes au sixième dépôt : le balayage passe par la zone où seul le titre fait dépasser.
    for (let extra = 1; extra <= 100; extra++) {
      const last = Array.from({ length: 8 }, (_, i) =>
        issueEvent('octo/z', i, i === 0 ? 'z'.repeat(extra) : 'z'.repeat(60)),
      );
      expect(embedLength(recap([...full, ...last]))).toBeLessThanOrEqual(EMBED_LIMITS.total);
    }
  });

  it('le résumé reste court', () => {
    const events = Array.from({ length: 30 }, (_, i) => issueEvent(`octo/d${String(i)}`, i));
    expect(recap(events).content.length).toBeLessThan(2000);
  });
});

describe('formatGitHubRecapEmbed : liens et messages de commit', () => {
  it('une URL hors de github.com, ou qui fermerait le lien, donne le texte sans lien', () => {
    const message = recap([], {
      ...NONE,
      issues: [
        othersIssue({ number: 1, url: 'https://evil.example/x' }),
        othersIssue({ number: 2, url: 'https://github.com/octo/demo/issues/2) [x](https://evil' }),
        othersIssue({ number: 3, url: 'https://github.com/o/r/issues/3)x' }),
      ],
    });
    expect(value(message, 'À regarder')).toBe(
      [
        '- Issue de visiteuse sur octo/demo : \\#1 Un titre',
        '- Issue de visiteuse sur octo/demo : \\#2 Un titre',
        '- Issue de visiteuse sur octo/demo : \\#3 Un titre',
      ].join('\n'),
    );
  });

  it('ignore un message de commit vide', () => {
    const message = recap([
      {
        kind: 'push',
        repo: 'octo/a',
        createdAt: at,
        branch: 'main',
        commits: { count: 2, messages: ['fix: un', '  '] },
      },
    ]);
    expect(value(message, 'octo/a')).toBe('- 2 commits\n  - fix: un');
  });

  it('garde un message de commit de 72 caractères entier, coupe à 73', () => {
    const message = recap([
      {
        kind: 'push',
        repo: 'octo/a',
        createdAt: at,
        branch: 'main',
        commits: { count: 2, messages: ['a'.repeat(72), 'b'.repeat(73)] },
      },
    ]);
    expect(value(message, 'octo/a')).toBe(
      ['- 2 commits', `  - ${'a'.repeat(72)}`, `  - ${'b'.repeat(71)}…`].join('\n'),
    );
  });

  it('coupe un message de commit à 72 caractères, un titre de PR à 120', () => {
    const long = 'm'.repeat(200);
    const message = recap([
      {
        kind: 'push',
        repo: 'octo/a',
        createdAt: at,
        branch: 'main',
        commits: { count: 1, messages: [long] },
      },
      {
        kind: 'pull_request',
        repo: 'octo/a',
        createdAt: at,
        action: 'opened',
        number: 1,
        title: long,
        url: 'https://github.com/octo/a/pull/1',
      },
    ]);
    const [, commit, pr] = (value(message, 'octo/a') ?? '').split('\n');
    expect(commit).toBe(`  - ${'m'.repeat(71)}…`);
    expect(pr).toBe(`- PR ouverte : [\\#1 ${'m'.repeat(116)}…](https://github.com/octo/a/pull/1)`);
  });
});

describe('formatGitHubRecapEmbed : changelogs des PR fusionnées', () => {
  function pr(number: number, body: string, fields: Partial<MergedPullRequest> = {}) {
    const repo = fields.repo ?? 'octo/a';
    return {
      repo,
      number,
      title: `Titre ${String(number)}`,
      url: `https://github.com/${repo}/pull/${String(number)}`,
      body,
      ...fields,
    };
  }
  const changelog = (text: string): string => `## Quoi\nX\n\n## Changelog\n${text}\n\n## Tests\nY`;
  const push: GitHubEvent = {
    kind: 'push',
    repo: 'octo/a',
    createdAt: at,
    branch: 'main',
    commits: { count: 2, messages: ['fix: un', 'fix: deux'] },
  };
  function prEvent(number: number, action: 'opened' | 'merged', repo = 'octo/a'): GitHubEvent {
    const url = `https://github.com/${repo}/pull/${String(number)}`;
    return { kind: 'pull_request', repo, createdAt: at, action, number, title: 'Titre', url };
  }

  it('phrases avant les commits, sans titres de commit ni doublon ; mêmes compteurs', () => {
    const events = [push, prEvent(5, 'merged'), prEvent(5, 'opened'), prEvent(6, 'opened')];
    const message = recap(events, undefined, [
      pr(5, changelog('Le récap montre\r\nune phrase par PR.')),
    ]);
    expect(value(message, 'octo/a')).toBe(
      [
        '- Le récap montre une phrase par PR. ([\\#5](https://github.com/octo/a/pull/5))',
        '- 2 commits',
        '- PR ouverte : [\\#6 Titre](https://github.com/octo/a/pull/6)',
      ].join('\n'),
    );
    expect(message.content).toBe(recap(events).content);
  });

  it.each([
    ['absente', '## Quoi\nX'],
    ['vide', changelog('<!-- aide -->')],
  ])('section %s : titre « (sans changelog) », les titres de commit restent', (_name, body) => {
    expect(value(recap([push], undefined, [pr(5, body)]), 'octo/a')).toBe(
      [
        '- Titre 5 (sans changelog) ([\\#5](https://github.com/octo/a/pull/5))',
        '- 2 commits',
        '  - fix: un',
        '  - fix: deux',
      ].join('\n'),
    );
  });

  it('« Aucun changement visible » : la PR n’apparaît pas, elle reste comptée', () => {
    const merged = [pr(5, changelog('aucun changement VISIBLE.'))];
    const message = recap([push, prEvent(5, 'merged')], undefined, merged);
    expect(value(message, 'octo/a')).toBe('- 2 commits\n  - fix: un\n  - fix: deux');
    expect(message.content).toBe('Récap GitHub : 2 commits, 1 PR fusionnée sur 1 dépôt');
    // Rien d'autre dans le dépôt : pas de champ vide, que Discord refuserait.
    const alone = recap([prEvent(5, 'merged')], undefined, merged);
    expect(alone.embed.fields).toEqual([]);
    expect(alone.content).toBe('Récap GitHub : 1 PR fusionnée sur 1 dépôt');
    expect(formatGitHubRecapEmbed([], undefined, merged)).toBeUndefined();
  });

  it('PR fusionnée la veille, hors de la liste du jour : sa ligne d’événement reste', () => {
    const message = recap([prEvent(4, 'merged')], undefined, [pr(5, changelog('Une phrase.'))]);
    expect(value(message, 'octo/a')).toContain('- PR fusionnée : [\\#4 Titre]');
  });

  it('PR d’un dépôt sans événement du compte : elle a son champ', () => {
    const merged = [pr(1, changelog('Une phrase.'), { repo: 'octo/b' })];
    expect(recap([push], undefined, merged).embed.fields.map((f) => f.name)).toEqual([
      'octo/a',
      'octo/b',
    ]);
    expect(recap([], undefined, merged).content).toBe('Récap GitHub : activité sur 1 dépôt');
  });

  it('le même numéro dans un autre dépôt n’est pas confondu', () => {
    const merged = [pr(5, changelog('Aucun changement visible'), { repo: 'octo/b' })];
    expect(value(recap([prEvent(5, 'merged')], undefined, merged), 'octo/a')).toContain('\\#5');
  });

  it.each([
    ['@everyone', '\\@everyone'],
    ['<@123>', '\\<\\@123\\>'],
    ['<#123>', '\\<\\#123\\>'],
    ['[x](https://evil)', '\\[x\\]\\(https:\u200b//evil\\)'],
    ['voir https://evil.example/x', 'voir https:\u200b//evil.example/x'],
    ['<https://evil.example>', '\\<https:\u200b//evil.example\\>'],
    ['# titre\n> **gras**\u2028fin', '\\# titre \\> \\*\\*gras\\*\\* fin'],
  ])('neutralise %j, en phrase comme en titre', (hostile, safe) => {
    const link = '([\\#5](https://github.com/octo/a/pull/5))';
    const phrase = recap([], undefined, [pr(5, changelog(`Le bot ${hostile}`))]);
    expect(value(phrase, 'octo/a')).toBe(`- Le bot ${safe} ${link}`);
    const title = recap([], undefined, [pr(5, '', { title: `Le bot ${hostile}` })]);
    expect(value(title, 'octo/a')).toBe(`- Le bot ${safe} (sans changelog) ${link}`);
  });

  it('URL de PR hors de github.com : numéro sans lien', () => {
    const merged = [pr(5, changelog('Une phrase.'), { url: 'https://evil.example/5' })];
    expect(value(recap([], undefined, merged), 'octo/a')).toBe('- Une phrase. (\\#5)');
  });

  it('garde 300 caractères, coupe à 301, jamais au milieu d’un emoji', () => {
    const phrase = (text: string): string =>
      (value(recap([], undefined, [pr(5, changelog(text))]), 'octo/a') ?? '')
        .replace(/^- /, '')
        .replace(/ \(\[.*$/, '');
    expect(phrase('é'.repeat(300))).toBe('é'.repeat(300));
    expect(phrase('é'.repeat(301))).toBe(`${'é'.repeat(299)}…`);
    const family = '👨‍👩‍👧'; // cinq points de code
    expect(phrase(`a${family.repeat(60)}`)).toBe(`a${family.repeat(59)}…`);
  });

  it.each([
    ['ordinaires', 'Le récap du soir montre une phrase par PR fusionnée. '.repeat(3)],
    ['longues et échappées', '*'.repeat(299) + 'a'],
    ['trop longues, en emojis', `a${'👨‍👩‍👧'.repeat(200)}`],
  ])('30 PR dans un dépôt, phrases %s : lignes entières, limites tenues', (_name, text) => {
    const merged = Array.from({ length: 30 }, (_, i) => pr(i + 1, changelog(text)));
    const message = recap([push], undefined, merged);
    const lines = (value(message, 'octo/a') ?? '').split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.join('\n').length).toBeLessThanOrEqual(EMBED_LIMITS.fieldValue);
    expect(embedLength(message)).toBeLessThanOrEqual(EMBED_LIMITS.total);
    expect(lines.at(-1)).toMatch(/^… et \d+ autres$/);
    for (const line of lines.slice(0, -1)) {
      expect(line).toMatch(/ \(\[\\#\d+\]\(https:\/\/github\.com\/octo\/a\/pull\/\d+\)\)$/);
    }
  });

  it('30 PR dans chacun de 24 dépôts : 25 champs et 6000 caractères au plus', () => {
    const merged = Array.from({ length: 24 }, (_, d) =>
      Array.from({ length: 30 }, (_, i) =>
        pr(i + 1, changelog('Une phrase. '.repeat(20)), { repo: `octo/d${String(d)}` }),
      ),
    ).flat();
    const message = recap([], undefined, merged);
    expect(embedLength(message)).toBeLessThanOrEqual(EMBED_LIMITS.total);
    expect(message.embed.fields.length).toBeLessThanOrEqual(EMBED_LIMITS.fields);
  });
});
