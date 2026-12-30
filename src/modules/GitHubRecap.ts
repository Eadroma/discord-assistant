import type { GitHubConfig } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { dayBounds, localDate } from '../format/agenda.js';
import {
  formatGitHubRecapEmbed,
  formatGitHubUnavailable,
  NO_GITHUB_ACTIVITY,
  type MergedPullRequest,
  type RecapMessage,
} from '../format/github.js';
import { COUNTER, localDay, type DailyCounters } from '../services/DailyCounters.js';
import { GitHubError, type GitHubClient, type GitHubEvent } from '../services/GitHubClient.js';
import type { EmbedMessenger, OwnerMessenger } from '../services/OwnerMessenger.js';
import type { PullRequestClient } from '../services/PullRequestClient.js';
import type { OthersActivity, RepoActivityClient } from '../services/RepoActivityClient.js';

export interface GitHubRecapDeps {
  readonly github: GitHubClient;
  /** Activité des autres sur les dépôts publics (section « Sur tes dépôts ») ; absente = section omise. */
  readonly activity?: RepoActivityClient | undefined;
  /** Texte simple pour la journée vide ou l'erreur, embed sinon. */
  readonly messenger: OwnerMessenger & EmbedMessenger;
  /** Seule l'heure du récap sert ici : le jeton reste dans le GitHubClient. */
  readonly config: Pick<GitHubConfig, 'cron'>;
  readonly logger: Logger;
  readonly now?: () => Date;
  /** Compteurs du bilan de la semaine (#31) ; absent = rien n'est compté. */
  readonly weekly?: { readonly counters: DailyCounters; readonly timezone: string } | undefined;
  /** PR fusionnées du jour (fuseau `TZ`) et leur changelog (#74) ; absent = commits seulement. */
  readonly changelog?:
    | {
        readonly pullRequests: Pick<PullRequestClient, 'listPullRequestsClosedBetween'>;
        readonly timezone: string;
      }
    | undefined;
}

const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Chaque jour (`GITHUB_RECAP_CRON`), envoie en DM l'activité GitHub des dernières 24 h, avec la
 * phrase « ## Changelog » des PR fusionnées depuis minuit.
 */
export class GitHubRecap implements Module {
  public readonly name = 'github-recap';
  public readonly tasks: readonly ScheduledTask[];
  private readonly github: GitHubClient;
  private readonly activity: RepoActivityClient | undefined;
  private readonly messenger: OwnerMessenger & EmbedMessenger;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly weekly: GitHubRecapDeps['weekly'];
  private readonly changelog: GitHubRecapDeps['changelog'];

  public constructor(deps: GitHubRecapDeps) {
    this.weekly = deps.weekly;
    this.changelog = deps.changelog;
    this.github = deps.github;
    this.activity = deps.activity;
    this.messenger = deps.messenger;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'daily-recap', cron: deps.config.cron, run: () => this.sendRecap() }];
  }

  public async sendRecap(): Promise<void> {
    const now = this.now();
    const since = new Date(now.getTime() - WINDOW_MS);
    let message: RecapMessage | undefined;
    try {
      const [events, others, merged] = await Promise.all([
        this.github.listEventsSince(since),
        this.othersSince(since),
        this.mergedToday(now),
      ]);
      message = formatGitHubRecapEmbed(events, others, merged);
      this.logger.info('récap GitHub prêt', { events: events.length });
      await this.count(events, others, now);
    } catch (error) {
      // Seul le code est gardé : ni le message d'origine, ni l'URL, ni le jeton.
      const code = error instanceof GitHubError ? error.code : 'erreur';
      this.logger.error('récap GitHub indisponible', { code });
      await this.messenger.send(formatGitHubUnavailable(code));
      return;
    }
    if (message === undefined) {
      await this.messenger.send(NO_GITHUB_ACTIVITY);
      return;
    }
    try {
      await this.messenger.sendEmbed(message.content, message.embed);
    } catch (error) {
      // Embed refusé par Discord : le propriétaire voit la panne au lieu de ne rien recevoir.
      this.logger.error('récap GitHub non envoyé', { code: errorCode(error) ?? 'erreur' });
      await this.messenger.send(formatGitHubUnavailable('embed'));
    }
  }

  /**
   * Compteurs du jour (fuseau `TZ`) pour le bilan de la semaine : commits, PR fusionnées, commits
   * par dépôt, nouvelles étoiles (celles de la section « Sur tes dépôts », rien si elle est omise).
   * Des nombres et des noms de dépôts seulement ; un échec est journalisé (code seul) et n'empêche
   * pas le récap.
   */
  private async count(
    events: readonly GitHubEvent[],
    others: OthersActivity | undefined,
    now: Date,
  ): Promise<void> {
    if (this.weekly === undefined) return;
    const { counters, timezone } = this.weekly;
    const day = localDay(now, timezone);
    const byRepo = new Map<string, number>();
    let merged = 0;
    for (const event of events) {
      if (event.kind === 'push' && event.commits !== undefined) {
        byRepo.set(event.repo, (byRepo.get(event.repo) ?? 0) + event.commits.count);
      } else if (event.kind === 'pull_request' && event.action === 'merged') {
        merged++;
      }
    }
    const commits = [...byRepo.values()].reduce((sum, n) => sum + n, 0);
    try {
      await counters.increment(day, COUNTER.commits, commits);
      await counters.increment(day, COUNTER.mergedPrs, merged);
      await counters.increment(day, COUNTER.stars, others?.stars.length ?? 0);
      for (const [repo, n] of byRepo) {
        await counters.increment(day, `${COUNTER.repoPrefix}${repo}`, n);
      }
    } catch (error) {
      this.logger.warn('compteurs de la semaine non enregistrés', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  /**
   * PR fusionnées dans la journée locale, de la plus ancienne à la plus récente. Liste vide si le
   * client manque ou échoue : le récap montre alors les commits, comme sans changelog.
   */
  private async mergedToday(now: Date): Promise<MergedPullRequest[]> {
    if (this.changelog === undefined) return [];
    const { pullRequests, timezone } = this.changelog;
    try {
      const { timeMin, timeMax } = dayBounds(localDate(now, timezone), timezone);
      const closed = await pullRequests.listPullRequestsClosedBetween(
        new Date(timeMin),
        new Date(timeMax),
      );
      return closed.pullRequests
        .filter((pr) => pr.merged)
        .sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime());
    } catch (error) {
      // Seul le code : ni dépôt, ni titre, ni URL.
      this.logger.warn('changelogs des PR omis', { code: errorCode(error) ?? 'erreur' });
      return [];
    }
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
