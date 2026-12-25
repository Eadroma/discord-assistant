import type { GitHubConfig } from '../config.js';
import type { Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatGitHubRecap, formatGitHubUnavailable } from '../format/github.js';
import { GitHubError, type GitHubClient } from '../services/GitHubClient.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';

export interface GitHubRecapDeps {
  readonly github: GitHubClient;
  readonly messenger: OwnerMessenger;
  /** Seule l'heure du récap sert ici : le jeton reste dans le GitHubClient. */
  readonly config: Pick<GitHubConfig, 'cron'>;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

/** Chaque jour (`GITHUB_RECAP_CRON`), envoie en DM l'activité GitHub des dernières 24 h. */
export class GitHubRecap implements Module {
  public readonly name = 'github-recap';
  public readonly tasks: readonly ScheduledTask[];
  private readonly github: GitHubClient;
  private readonly messenger: OwnerMessenger;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: GitHubRecapDeps) {
    this.github = deps.github;
    this.messenger = deps.messenger;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'daily-recap', cron: deps.config.cron, run: () => this.sendRecap() }];
  }

  public async sendRecap(): Promise<void> {
    const since = new Date(this.now().getTime() - WINDOW_MS);
    let text: string;
    try {
      const events = await this.github.listEventsSince(since);
      text = formatGitHubRecap(events);
      this.logger.info('récap GitHub prêt', { events: events.length });
    } catch (error) {
      // Seul le code est gardé : ni le message d'origine, ni l'URL, ni le jeton.
      const code = error instanceof GitHubError ? error.code : 'erreur';
      this.logger.error('récap GitHub indisponible', { code });
      text = formatGitHubUnavailable(code);
    }
    await this.messenger.send(text);
  }
}
