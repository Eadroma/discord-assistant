import type { GitHubConfig } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatGitHubRecap, formatGitHubUnavailable } from '../format/github.js';
import { GitHubError, type GitHubClient } from '../services/GitHubClient.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { OthersActivity, RepoActivityClient } from '../services/RepoActivityClient.js';

export interface GitHubRecapDeps {
  readonly github: GitHubClient;
  /** Activité des autres sur les dépôts publics (section « Sur tes dépôts ») ; absente = section omise. */
  readonly activity?: RepoActivityClient | undefined;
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
  private readonly activity: RepoActivityClient | undefined;
  private readonly messenger: OwnerMessenger;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: GitHubRecapDeps) {
    this.github = deps.github;
    this.activity = deps.activity;
    this.messenger = deps.messenger;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'daily-recap', cron: deps.config.cron, run: () => this.sendRecap() }];
  }

  public async sendRecap(): Promise<void> {
    const since = new Date(this.now().getTime() - WINDOW_MS);
    let text: string;
    try {
      const [events, others] = await Promise.all([
        this.github.listEventsSince(since),
        this.othersSince(since),
      ]);
      text = formatGitHubRecap(events, others);
      this.logger.info('récap GitHub prêt', { events: events.length });
    } catch (error) {
      // Seul le code est gardé : ni le message d'origine, ni l'URL, ni le jeton.
      const code = error instanceof GitHubError ? error.code : 'erreur';
      this.logger.error('récap GitHub indisponible', { code });
      text = formatGitHubUnavailable(code);
    }
    await this.messenger.send(text);
  }

  /** Activité des autres, ou `undefined` (section omise) si le client manque ou échoue. */
  private async othersSince(since: Date): Promise<OthersActivity | undefined> {
    if (this.activity === undefined) return undefined;
    try {
      return await this.activity.listOthersActivitySince(since);
    } catch (error) {
      // Seul le code : ni dépôt, ni compte, ni URL.
      this.logger.warn('section « Sur tes dépôts » omise', { code: errorCode(error) ?? 'erreur' });
      return undefined;
    }
  }
}
