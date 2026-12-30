import type { GitHubConfig } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import {
  formatGitHubRecapEmbed,
  formatGitHubUnavailable,
  isMerge,
  NO_GITHUB_ACTIVITY,
  type MergedWindow,
  type RecapMessage,
} from '../format/github.js';
import { COUNTER, localDay, type DailyCounters } from '../services/DailyCounters.js';
import { GitHubError, type GitHubClient, type GitHubEvent } from '../services/GitHubClient.js';
import type { EmbedMessenger, OwnerMessenger } from '../services/OwnerMessenger.js';
import type { ClosedPullRequest, PullRequestClient } from '../services/PullRequestClient.js';
import type { OthersActivity, RepoActivityClient } from '../services/RepoActivityClient.js';
import type { StateStore } from '../services/StateStore.js';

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
  /**
   * PR fusionnées depuis le dernier récap et leur changelog (#74), et l'état qui garde la date de ce
   * récap ; absent = commits seulement.
   */
  readonly changelog?:
    | {
        readonly pullRequests: Pick<PullRequestClient, 'listPullRequestsClosedBetween'>;
        readonly state: StateStore;
      }
    | undefined;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Fenêtre des changelogs, au plus : après une longue panne, le récap reste lisible. */
const MAX_WINDOW_MS = 7 * DAY_MS;
/**
 * Retard possible de l'index de recherche de GitHub : la fenêtre s'arrête avant le récap, et une PR
 * fusionnée juste avant lui attend le suivant.
 */
export const SEARCH_LAG_MS = 10 * 60 * 1000;
/** Date ISO de la fin de la fenêtre du dernier récap envoyé ; rien d'autre. */
export const LAST_SENT_KEY = 'githubRecap:lastSentAt';

/**
 * Chaque jour (`GITHUB_RECAP_CRON`), envoie en DM l'activité GitHub des dernières 24 h, avec la
 * phrase « ## Changelog » des PR fusionnées depuis le dernier récap envoyé.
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
    const since = new Date(now.getTime() - DAY_MS);
    let message: RecapMessage | undefined;
    let merged: MergedWindow | undefined;
    try {
      // Les fusions des 10 min écartées du récap précédent, au cas où la recherche ne les a pas.
      const from = this.changelog === undefined ? since : new Date(since.getTime() - SEARCH_LAG_MS);
      const [found, others, prs] = await Promise.all([
        this.github.listEventsSince(from),
        this.othersSince(since),
        this.mergedSinceLastRecap(now),
      ]);
      merged = prs;
      const events = found.filter((e) => e.createdAt >= since);
      const late = found.filter((e) => e.createdAt < since && isMerge(e));
      message = formatGitHubRecapEmbed(
        merged === undefined ? events : [...events, ...late],
        others,
        merged,
      );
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
      await this.markSent(merged);
      return;
    }
    try {
      await this.messenger.sendEmbed(message.content, message.embed);
    } catch (error) {
      // Embed refusé par Discord : le propriétaire voit la panne au lieu de ne rien recevoir.
      this.logger.error('récap GitHub non envoyé', { code: errorCode(error) ?? 'erreur' });
      await this.messenger.send(formatGitHubUnavailable('embed'));
      return;
    }
    await this.markSent(merged);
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
   * PR fusionnées depuis le dernier récap envoyé, de la plus ancienne à la plus récente, ou
   * `undefined` si le client manque ou échoue : le récap montre alors les commits seuls.
   */
  private async mergedSinceLastRecap(now: Date): Promise<MergedWindow | undefined> {
    if (this.changelog === undefined) return undefined;
    const until = new Date(now.getTime() - SEARCH_LAG_MS);
    const since = await this.windowStart(now, until, this.changelog.state);
    // Une recherche par jour couvert : chacune lit 100 PR au plus.
    const span = until.getTime() - since.getTime();
    const days = Math.max(1, Math.round(span / DAY_MS));
    const bound = (i: number): Date => new Date(since.getTime() + Math.round((span * i) / days));
    const found: ClosedPullRequest[] = [];
    let truncated = false;
    try {
      for (let i = 0; i < days; i++) {
        const result = await this.changelog.pullRequests.listPullRequestsClosedBetween(
          bound(i),
          bound(i + 1),
          { details: false },
        );
        found.push(...result.pullRequests);
        truncated ||= result.truncated;
      }
    } catch (error) {
      // Seul le code : ni dépôt, ni titre, ni URL.
      this.logger.warn('changelogs des PR omis', { code: errorCode(error) ?? 'erreur' });
      return undefined;
    }
    return {
      since,
      until,
      truncated,
      pullRequests: found
        .filter((pr) => pr.merged)
        .sort((a, b) => a.closedAt.getTime() - b.closedAt.getTime()),
    };
  }

  /** Fin de la fenêtre du dernier récap envoyé, 7 jours au plus ; 24 h sans date utilisable. */
  private async windowStart(now: Date, until: Date, state: StateStore): Promise<Date> {
    let last: Date | undefined;
    try {
      last = isoDate(await state.get(LAST_SENT_KEY));
    } catch (error) {
      this.logger.warn('date du dernier récap illisible', { code: errorCode(error) ?? 'erreur' });
    }
    if (last === undefined || last >= until) return new Date(now.getTime() - DAY_MS);
    return new Date(Math.max(last.getTime(), now.getTime() - MAX_WINDOW_MS));
  }

  /**
   * Après un envoi réussi : la prochaine fenêtre commence où celle-ci s'arrête. Sans effet si les PR
   * n'ont pas pu être lues : le récap suivant les reprend.
   */
  private async markSent(merged: MergedWindow | undefined): Promise<void> {
    if (this.changelog === undefined || merged === undefined) return;
    try {
      await this.changelog.state.set(LAST_SENT_KEY, merged.until.toISOString());
    } catch (error) {
      this.logger.warn('date du récap non enregistrée', { code: errorCode(error) ?? 'erreur' });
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

/** Date écrite par `toISOString()`, et rien d'autre : `Date.parse` accepte aussi « 5 » ou « 2026 ». */
function isoDate(value: string | undefined): Date | undefined {
  const date = new Date(value ?? '');
  return !Number.isNaN(date.getTime()) && date.toISOString() === value ? date : undefined;
}
