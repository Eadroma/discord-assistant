import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatWeeklyReport } from '../format/weekly.js';
import {
  addDays,
  COUNTER,
  daysEndingAt,
  localDay,
  type DailyCounters,
} from '../services/DailyCounters.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';

/** Jours couverts par un bilan, et jours gardés dans l'état (les plus anciens sont supprimés). */
export const WEEK_DAYS = 7;
export const KEPT_DAYS = 14;
const TOP_REPOS = 3;

export interface WeeklyReportDeps {
  readonly counters: DailyCounters;
  readonly messenger: OwnerMessenger;
  readonly config: { readonly cron: string; readonly timezone: string };
  readonly logger: Logger;
  readonly now?: () => Date;
}

/**
 * Chaque semaine (`WEEKLY_CRON`, dimanche 20 h par défaut), un DM qui additionne les compteurs des
 * 7 jours qui précèdent le jour du bilan (dans le fuseau `TZ`) : chaque récap quotidien compte
 * dans exactement un bilan, quelle que soit l'heure du récap par rapport à celle du bilan. Puis
 * les jours de plus de 14 jours sont supprimés. Les journaux ne contiennent que des nombres.
 */
export class WeeklyReport implements Module {
  public readonly name = 'weekly-report';
  public readonly tasks: readonly ScheduledTask[];
  private readonly counters: DailyCounters;
  private readonly messenger: OwnerMessenger;
  private readonly timezone: string;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: WeeklyReportDeps) {
    this.counters = deps.counters;
    this.messenger = deps.messenger;
    this.timezone = deps.config.timezone;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'weekly-report', cron: deps.config.cron, run: () => this.report() }];
  }

  public async report(): Promise<void> {
    const today = localDay(this.now(), this.timezone);
    const days = daysEndingAt(addDays(today, -1), WEEK_DAYS);
    const totals = await this.counters.sum(days, '');
    const value = (key: string) => totals[key] ?? 0;
    const topRepos = Object.entries(totals)
      .filter(([key, n]) => key.startsWith(COUNTER.repoPrefix) && n > 0)
      .map(([key, commits]) => ({ repo: key.slice(COUNTER.repoPrefix.length), commits }))
      .sort((a, b) => b.commits - a.commits || a.repo.localeCompare(b.repo))
      .slice(0, TOP_REPOS);
    const sites = Object.entries(totals)
      .filter(([key, n]) => key.startsWith(COUNTER.siteChecksPrefix) && n > 0)
      .map(([key, checks]) => {
        const id = key.slice(COUNTER.siteChecksPrefix.length);
        return { id, checks, up: value(`${COUNTER.siteUpPrefix}${id}`) };
      })
      .sort((a, b) => a.id.localeCompare(b.id));
    const summary = {
      commits: value(COUNTER.commits),
      mergedPrs: value(COUNTER.mergedPrs),
      contacts: value(COUNTER.contacts),
      stars: value(COUNTER.stars),
    };
    await this.messenger.send(
      formatWeeklyReport({
        from: days[0] ?? today,
        to: days.at(-1) ?? today,
        topRepos,
        sites,
        ...summary,
      }),
    );
    // Nombres seulement : aucun nom de dépôt au journal (un dépôt peut être privé).
    this.logger.info('bilan de la semaine envoyé', {
      ...summary,
      repos: topRepos.length,
      sites: sites.length,
    });

    try {
      const removed = await this.counters.purgeBefore(addDays(today, -KEPT_DAYS));
      if (removed > 0) this.logger.info('anciens jours supprimés', { days: removed });
    } catch (error) {
      this.logger.warn('échec de la purge des anciens jours', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }
}
