import {
  EmbedBuilder,
  MessageFlags,
  type ChatInputCommandInteraction,
  type InteractionDeferReplyOptions,
  type InteractionEditReplyOptions,
} from 'discord.js';
import { describe, expect, it } from 'vitest';
import {
  NO_PENDING_PRS,
  PENDING_PRS_TITLE,
  PENDING_PRS_UNAVAILABLE,
} from '../../src/format/pendingPrs.js';
import { PendingPrs } from '../../src/modules/PendingPrs.js';
import { GitHubError } from '../../src/services/GitHubHttp.js';
import type { OpenPullRequest } from '../../src/services/PullRequestClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';

const NOW = new Date('2026-12-26T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

function openPr(number: number, title = `PR ${String(number)}`): OpenPullRequest {
  return {
    repo: 'octo/prive',
    number,
    title,
    url: `https://github.com/octo/prive/pull/${String(number)}`,
    draft: false,
    createdAt: new Date(NOW.getTime() - number * DAY),
  };
}

/** Fausse interaction locale : garde l'ordre des appels (avec ceux du client GitHub) et les options. */
function fakeInteraction(order: string[]) {
  const defers: InteractionDeferReplyOptions[] = [];
  const edits: InteractionEditReplyOptions[] = [];
  const interaction = {
    deferReply: (options: InteractionDeferReplyOptions) => {
      order.push('deferReply');
      defers.push(options);
      return Promise.resolve();
    },
    editReply: (options: InteractionEditReplyOptions) => {
      order.push('editReply');
      edits.push(options);
      return Promise.resolve();
    },
  };
  return {
    interaction: interaction as unknown as ChatInputCommandInteraction,
    defers,
    edits,
  };
}

function setup() {
  const github = new FakePullRequestClient();
  const logger = new FakeLogger();
  const order: string[] = [];
  const original = github.listOpenPullRequests.bind(github);
  github.listOpenPullRequests = () => {
    order.push('github');
    return original();
  };
  const module = new PendingPrs({ github, logger, now: () => NOW });
  return { github, logger, order, module, ...fakeInteraction(order) };
}

function description(edit: InteractionEditReplyOptions | undefined): string | undefined {
  const embed = edit?.embeds?.[0];
  return embed instanceof EmbedBuilder ? embed.data.description : undefined;
}

describe('PendingPrs', () => {
  it('expose /pr, masquée par défaut (setDefaultMemberPermissions(0))', () => {
    const { module } = setup();
    expect(module.commands).toHaveLength(1);
    const json = module.commands[0]?.data.toJSON();
    expect(json?.name).toBe('pr');
    expect(json?.default_member_permissions).toBe('0');
  });

  it('deferReply éphémère avant tout appel à GitHub, puis un embed sans mention', async () => {
    const { github, module, interaction, order, defers, edits } = setup();
    github.open = { pullRequests: [openPr(1), openPr(2)], truncated: false };
    for (const n of [1, 2]) {
      github.statuses.set(`octo/prive#${String(n)}`, {
        repo: 'octo/prive',
        number: n,
        headSha: 'a'.repeat(40),
        ci: 'success',
        changesRequested: false,
        reviewed: n === 1,
        openedAt: openPr(n).createdAt,
      });
    }

    await module.commands[0]?.execute(interaction);

    expect(order).toEqual(['deferReply', 'github', 'editReply']);
    expect(defers).toEqual([{ flags: MessageFlags.Ephemeral }]);
    expect(edits).toHaveLength(1);
    expect(edits[0]?.allowedMentions).toEqual({ parse: [] });
    const embed = edits[0]?.embeds?.[0];
    expect(embed instanceof EmbedBuilder ? embed.data.title : undefined).toBe(PENDING_PRS_TITLE);
    const lines = description(edits[0])?.split('\n') ?? [];
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('#2 PR 2');
    expect(lines[0]).toContain('CI verte · pas de relecture · 2 j');
    expect(lines[1]).toContain('relue · 1 j');
  });

  it('aucune PR : « Aucune PR ouverte. »', async () => {
    const { module, interaction, edits } = setup();
    await module.execute(interaction);
    expect(description(edits[0])).toBe(NO_PENDING_PRS);
  });

  it('ne lit le statut que des 15 PR affichées, les plus anciennes', async () => {
    const { github, module, interaction, edits } = setup();
    github.open = {
      pullRequests: Array.from({ length: 20 }, (_, i) => openPr(i + 1)),
      truncated: false,
    };
    github.error = undefined;
    await module.execute(interaction);
    const statusCalls = github.calls.filter((c) => c.startsWith('status:'));
    expect(statusCalls).toHaveLength(15);
    expect(statusCalls).not.toContain('status:octo/prive#1');
    expect(statusCalls).toContain('status:octo/prive#20');
    expect(description(edits[0])).toMatch(/et 5 autres$/);
  });

  it('lit 5 statuts à la fois au plus, dans l’ordre d’affichage', async () => {
    const { github, module, interaction, edits } = setup();
    github.open = {
      pullRequests: Array.from({ length: 12 }, (_, i) => openPr(i + 1)),
      truncated: false,
    };
    let inFlight = 0;
    let maxInFlight = 0;
    let read = 0;
    github.getPullRequestStatus = async (repo, number) => {
      inFlight++;
      read++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // Les dernières demandées finissent les premières : l'ordre ne vient pas des réponses.
      await new Promise<void>((resolve) => setTimeout(resolve, number));
      inFlight--;
      return {
        repo,
        number,
        headSha: 'a'.repeat(40),
        ci: 'success',
        changesRequested: false,
        reviewed: false,
        openedAt: openPr(number).createdAt,
      };
    };
    await module.execute(interaction);
    expect(read).toBe(12);
    expect(maxInFlight).toBe(5);
    const lines = description(edits[0])?.split('\n') ?? [];
    expect(lines.map((line) => /#(\d+)/.exec(line)?.[1])).toEqual(
      Array.from({ length: 12 }, (_, i) => String(12 - i)),
    );
  });

  it('statut illisible : la ligne reste, le journal ne garde que des compteurs et le code', async () => {
    const { github, logger, module, interaction, edits } = setup();
    github.open = { pullRequests: [openPr(1, 'Titre secret')], truncated: false };
    // Aucun statut prévu : le double rejette avec un message qui cite la PR.
    await module.execute(interaction);
    expect(description(edits[0])).toContain('CI inconnue · relectures inconnues');
    expect(logger.byLevel('warn')[0]?.context).toEqual({ failed: 1, code: 'erreur' });
    expect(JSON.stringify(logger.entries)).not.toMatch(/octo|prive|secret/i);
  });

  it('GitHub indisponible : message court, sans détail, code seul au journal', async () => {
    const { github, logger, module, interaction, defers, edits } = setup();
    github.error = Object.assign(new GitHubError('503'), {
      message: 'https://api.github.com/search/issues?q=user:octo',
    });
    await module.execute(interaction);
    expect(defers).toHaveLength(1);
    expect(description(edits[0])).toBe(PENDING_PRS_UNAVAILABLE);
    expect(JSON.stringify(edits)).not.toMatch(/503|api\.github|octo/);
    expect(logger.byLevel('error')[0]?.context).toEqual({ code: '503' });
    expect(JSON.stringify(logger.entries)).not.toContain('api.github');
  });

  it('erreur inattendue (sans code) : code « erreur »', async () => {
    const { github, logger, module, interaction } = setup();
    github.error = new Error('détail interne');
    await module.execute(interaction);
    expect(logger.byLevel('error')[0]?.context).toEqual({ code: 'erreur' });
  });
});
