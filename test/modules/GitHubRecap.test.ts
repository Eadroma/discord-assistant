import { describe, expect, it } from 'vitest';
import { NO_GITHUB_ACTIVITY } from '../../src/format/github.js';
import { GitHubRecap } from '../../src/modules/GitHubRecap.js';
import { GitHubError } from '../../src/services/GitHubClient.js';
import { FakeGitHubClient } from '../doubles/FakeGitHubClient.js';
import { FakeRepoActivityClient } from '../doubles/FakeRepoActivityClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';

const NOW = new Date('2026-12-25T20:00:00Z');

function setup() {
  const github = new FakeGitHubClient();
  const messenger = new FakeMessenger();
  const logger = new FakeLogger();
  const recap = new GitHubRecap({
    github,
    messenger,
    config: { cron: '0 21 * * *' },
    logger,
    now: () => NOW,
  });
  return { github, messenger, logger, recap };
}

describe('GitHubRecap', () => {
  it('déclare la tâche daily-recap avec le cron de la config', () => {
    const { recap } = setup();
    expect(recap.tasks.map((t) => [t.name, t.cron])).toEqual([['daily-recap', '0 21 * * *']]);
  });

  it('envoie le récap des dernières 24 h en DM', async () => {
    const { github, messenger, recap } = setup();
    github.events = [
      {
        kind: 'issue',
        repo: 'octo/alpha',
        createdAt: NOW,
        action: 'opened',
        number: 1,
        title: 'Premier',
        url: 'https://github.com/octo/alpha/issues/1',
      },
    ];
    await recap.tasks[0]?.run();
    expect(github.calls).toEqual([new Date('2026-12-24T20:00:00Z')]);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**octo/alpha**');
  });

  it('journée vide : message court', async () => {
    const { messenger, recap } = setup();
    await recap.sendRecap();
    expect(messenger.sent).toEqual([NO_GITHUB_ACTIVITY]);
  });

  it('erreur du client : DM d’indisponibilité et une ligne de journal', async () => {
    const { github, messenger, logger, recap } = setup();
    github.error = new GitHubError('403');
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (403)']);
    expect(logger.byLevel('error')).toEqual([
      expect.objectContaining({ message: 'récap GitHub indisponible', context: { code: '403' } }),
    ]);
  });

  it('erreur inattendue : code générique, message d’origine ni journalisé ni envoyé', async () => {
    const { github, messenger, logger, recap } = setup();
    github.error = new Error('détail interne');
    await recap.sendRecap();
    expect(messenger.sent).toEqual(['Récap GitHub indisponible (erreur)']);
    expect(JSON.stringify(logger.entries)).not.toContain('détail interne');
  });
});

describe('GitHubRecap : activité des autres', () => {
  function setupWithActivity() {
    const github = new FakeGitHubClient();
    const activity = new FakeRepoActivityClient();
    const messenger = new FakeMessenger();
    const logger = new FakeLogger();
    const recap = new GitHubRecap({
      github,
      activity,
      messenger,
      config: { cron: '0 21 * * *' },
      logger,
      now: () => NOW,
    });
    return { github, activity, messenger, logger, recap };
  }

  it('ajoute la section avec la même fenêtre de 24 h', async () => {
    const { activity, messenger, recap } = setupWithActivity();
    activity.activity = {
      issues: [],
      stars: [{ repo: 'octo/demo', user: 'etoile', at: NOW }],
      forks: [],
    };
    await recap.sendRecap();
    expect(activity.calls).toEqual([new Date('2026-12-24T20:00:00Z')]);
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**Sur tes dépôts**');
    expect(messenger.sent[0]).toContain('Étoile de etoile sur octo/demo');
  });

  it('erreur de cette partie : le récap part sans la section, le journal ne garde que le code', async () => {
    const { github, activity, messenger, logger, recap } = setupWithActivity();
    github.events = [
      { kind: 'create', repo: 'octo/alpha', createdAt: NOW, refType: 'repository', ref: undefined },
    ];
    activity.error = Object.assign(new Error('https://api.github.com/repos/octo/prive'), {
      code: '502',
    });
    await recap.sendRecap();
    expect(messenger.sent).toHaveLength(1);
    expect(messenger.sent[0]).toContain('**octo/alpha**');
    expect(messenger.sent[0]).not.toContain('Sur tes dépôts');
    expect(logger.byLevel('warn')).toEqual([expect.objectContaining({ context: { code: '502' } })]);
    expect(JSON.stringify(logger.entries)).not.toContain('prive');
  });

  it('sans client : le récap reste celui d’avant', async () => {
    const { messenger, recap } = setup();
    await recap.sendRecap();
    expect(messenger.sent).toEqual([NO_GITHUB_ACTIVITY]);
  });
});
