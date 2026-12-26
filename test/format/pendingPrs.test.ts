import { describe, expect, it } from 'vitest';
import {
  EMBED_DESCRIPTION_LIMIT,
  formatAge,
  formatPendingPrs,
  MAX_PENDING_LINES,
  NO_PENDING_PRS,
  type PendingPr,
} from '../../src/format/pendingPrs.js';
import type { OpenPullRequest } from '../../src/services/PullRequestClient.js';

const NOW = new Date('2026-12-26T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function pr(number: number, fields: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    repo: 'octo/demo',
    number,
    title: `PR ${String(number)}`,
    url: `https://github.com/octo/demo/pull/${String(number)}`,
    draft: false,
    createdAt: new Date(NOW.getTime() - number * DAY),
    ...fields,
  };
}

const ok = { ci: 'success', reviewed: true, changesRequested: false } as const;

describe('format/pendingPrs', () => {
  it('0 PR : « Aucune PR ouverte. »', () => {
    expect(formatPendingPrs([], { now: NOW })).toBe(NO_PENDING_PRS);
  });

  it('3 PR : de la plus ancienne à la plus récente, avec CI, relectures et ancienneté', () => {
    const prs: PendingPr[] = [
      { pr: pr(1), status: ok },
      { pr: pr(3), status: { ci: 'failure', reviewed: true, changesRequested: true } },
      {
        pr: pr(2, { draft: true }),
        status: { ci: 'pending', reviewed: false, changesRequested: false },
      },
    ];
    expect(formatPendingPrs(prs, { now: NOW }).split('\n')).toEqual([
      '- [octo/demo\\#3 PR 3](https://github.com/octo/demo/pull/3) · CI rouge · changements demandés · 3 j',
      '- [octo/demo\\#2 PR 2](https://github.com/octo/demo/pull/2) · brouillon · CI en cours · pas de relecture · 2 j',
      '- [octo/demo\\#1 PR 1](https://github.com/octo/demo/pull/1) · CI verte · relue · 1 j',
    ]);
  });

  it('sans CI ou statut illisible', () => {
    const text = formatPendingPrs(
      [
        { pr: pr(1), status: { ci: 'none', reviewed: false, changesRequested: false } },
        { pr: pr(2), status: undefined },
      ],
      { now: NOW },
    );
    expect(text).toContain('sans CI · pas de relecture');
    expect(text).toContain('CI inconnue · relectures inconnues');
  });

  it(`20 PR : ${String(MAX_PENDING_LINES)} lignes puis « et 5 autres »`, () => {
    const prs = Array.from({ length: 20 }, (_, i) => ({ pr: pr(i + 1), status: ok }));
    const lines = formatPendingPrs(prs, { now: NOW }).split('\n');
    expect(lines).toHaveLength(MAX_PENDING_LINES + 1);
    expect(lines[0]).toContain('#20 PR 20');
    expect(lines.at(-1)).toBe('et 5 autres');
  });

  it('total plus grand que les PR détaillées, et recherche tronquée', () => {
    const lines = formatPendingPrs([{ pr: pr(1), status: ok }], {
      now: NOW,
      total: 2,
      truncated: true,
    }).split('\n');
    expect(lines.slice(1)).toEqual([
      'et 1 autre',
      'liste incomplète (limite de la recherche GitHub)',
    ]);
  });

  it('ancienneté en heures ou en jours', () => {
    expect(formatAge(new Date(NOW.getTime() - 3 * DAY - 5000), NOW)).toBe('3 j');
    expect(formatAge(new Date(NOW.getTime() - DAY), NOW)).toBe('1 j');
    expect(formatAge(new Date(NOW.getTime() - 5 * 60 * 60 * 1000), NOW)).toBe('5 h');
    expect(formatAge(new Date(NOW.getTime() - 10 * 60 * 1000), NOW)).toBe('< 1 h');
    expect(formatAge(new Date(NOW.getTime() + 1000), NOW)).toBe('< 1 h');
  });

  it('titre : échappé, une ligne, « :// » coupé, @everyone neutralisé', () => {
    const text = formatPendingPrs(
      [
        {
          pr: pr(1, { title: '**urgent** @everyone\nvoir https://evil.example](x) `code`' }),
          status: ok,
        },
      ],
      { now: NOW },
    );
    expect(text.split('\n')).toHaveLength(1);
    const linkText = text.slice(text.indexOf('[') + 1, text.indexOf('](https://github.com/'));
    expect(linkText).toBe(
      'octo/demo\\#1 \\*\\*urgent\\*\\* \\@everyone voir https:\u200b//evil.example\\]\\(x\\) \\`code\\`',
    );
  });

  it('titre coupé à 80 graphèmes', () => {
    const text = formatPendingPrs([{ pr: pr(1, { title: 'é'.repeat(200) }), status: ok }], {
      now: NOW,
    });
    expect(text).toContain('…](');
    expect(text).not.toContain('é'.repeat(80));
  });

  it('lien non sûr : reconstruit depuis le dépôt et le numéro', () => {
    const text = formatPendingPrs(
      [
        {
          pr: pr(4, { url: 'https://github.com/octo/demo/pull/4) [x](https://evil.example' }),
          status: ok,
        },
      ],
      { now: NOW },
    );
    expect(text).toContain('](https://github.com/octo/demo/pull/4) ·');
    expect(text).not.toContain('evil');
  });

  it(`ne dépasse jamais ${String(EMBED_DESCRIPTION_LIMIT)} caractères`, () => {
    const long = 'a'.repeat(100);
    const prs = Array.from({ length: 15 }, (_, i) => ({
      pr: pr(i + 1, {
        repo: `${long}/${long}`,
        url: 'https://evil.example',
        title: '*'.repeat(80),
      }),
      status: ok,
    }));
    const text = formatPendingPrs(prs, { now: NOW });
    expect(text.length).toBeLessThanOrEqual(EMBED_DESCRIPTION_LIMIT);
    expect(text).toMatch(/et \d+ autres$/);
  });
});
