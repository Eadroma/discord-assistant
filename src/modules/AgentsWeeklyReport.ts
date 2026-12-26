import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import {
  formatAgentsReport,
  median,
  type AgentStats,
  type AgentsReport,
} from '../format/agentsReport.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { ClosedPullRequest, PullRequestClient } from '../services/PullRequestClient.js';

export interface AgentsWeeklyReportConfig {
  /** `AGENTS_REPORT_CRON`, `0 9 * * 1` par défaut. */
  readonly cron: string;
  /** `AGENT_PR_MARKER` : une PR d'agent contient ce texte dans sa description. */
  readonly marker: string;
  readonly timezone: string;
}

export interface AgentsWeeklyReportDeps {
  readonly pullRequests: Pick<PullRequestClient, 'listPullRequestsClosedBetween'>;
  readonly messenger: OwnerMessenger;
  readonly config: AgentsWeeklyReportConfig;
  readonly logger: Logger;
  readonly now?: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Chaque semaine, un DM avec le bilan des PR des agents sur la semaine précédente (lundi 00:00 à
 * lundi 00:00, fuseau `TZ`) : fusionnées, fermées, corrigées après ouverture, délai médian, détail
 * par dépôt. Les agents utilisent le compte du propriétaire : on les reconnaît au marqueur.
 * Journaux : compteurs et codes seulement (un dépôt peut être privé).
 */
export class AgentsWeeklyReport implements Module {
  public readonly name = 'agents-weekly-report';
  public readonly tasks: readonly ScheduledTask[];
  private readonly pullRequests: AgentsWeeklyReportDeps['pullRequests'];
  private readonly messenger: OwnerMessenger;
  private readonly config: AgentsWeeklyReportConfig;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: AgentsWeeklyReportDeps) {
    this.pullRequests = deps.pullRequests;
    this.messenger = deps.messenger;
    this.config = deps.config;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.tasks = [{ name: 'weekly-report', cron: deps.config.cron, run: () => this.sendReport() }];
  }

  public async sendReport(): Promise<void> {
    const { start, days } = previousWeek(this.now(), this.config.timezone);
    const found: ClosedPullRequest[] = [];
    let truncated = false;
    try {
      // Un appel par jour : chaque appel ne détaille que quelques PR, et la semaine en compte plus.
      for (let i = 0; i < days.length - 1; i++) {
        const from = days[i];
        const to = days[i + 1];
        if (from === undefined || to === undefined) continue;
        const result = await this.pullRequests.listPullRequestsClosedBetween(from, to);
        truncated ||= result.truncated;
        found.push(...result.pullRequests);
      }
    } catch (error) {
      this.logger.error('bilan des agents indisponible', { code: errorCode(error) ?? 'erreur' });
      await this.messenger.send(
        `**PR des agents, semaine du ${start}**\nBilan indisponible : GitHub n'a pas répondu.`,
      );
      return;
    }
    const agents = found.filter((pr) => pr.body.includes(this.config.marker));
    const report = buildReport(start, agents, truncated);
    await this.messenger.send(formatAgentsReport(report));
    this.logger.info('bilan des agents envoyé', {
      prs: agents.length,
      repos: report.byRepo.length,
    });
  }
}

/** Calcule le bilan à partir des PR d'agents fermées pendant la semaine. */
export function buildReport(
  weekStart: string,
  prs: readonly ClosedPullRequest[],
  truncated: boolean,
): AgentsReport {
  const byRepo = new Map<string, ClosedPullRequest[]>();
  for (const pr of prs) byRepo.set(pr.repo, [...(byRepo.get(pr.repo) ?? []), pr]);
  return {
    weekStart,
    total: stats(prs),
    medianMergeMs: median(
      prs.filter((pr) => pr.merged).map((pr) => pr.closedAt.getTime() - pr.createdAt.getTime()),
    ),
    byRepo: [...byRepo]
      .map(([repo, list]) => ({ repo, ...stats(list) }))
      .sort(
        (a, b) =>
          b.merged + b.closedUnmerged - (a.merged + a.closedUnmerged) ||
          a.repo.localeCompare(b.repo),
      ),
    truncated,
  };
}

function stats(prs: readonly ClosedPullRequest[]): AgentStats {
  const measured = prs.filter((pr) => pr.commitsAfterOpen !== undefined);
  return {
    merged: prs.filter((pr) => pr.merged).length,
    closedUnmerged: prs.filter((pr) => !pr.merged).length,
    rewritten: measured.filter((pr) => (pr.commitsAfterOpen ?? 0) > 0).length,
    measured: measured.length,
  };
}

/**
 * La semaine complète qui précède `now` dans le fuseau : son lundi (`AAAA-MM-JJ`) et les 8 bornes
 * de minuit, du lundi au lundi suivant, en instants UTC (justes aux changements d'heure).
 */
export function previousWeek(now: Date, timezone: string): { start: string; days: Date[] } {
  const today = localDate(now, timezone);
  const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7; // lundi = 0
  const thisMonday = Date.parse(`${today}T00:00:00Z`) - weekday * DAY_MS;
  const ymds = Array.from({ length: 8 }, (_, i) =>
    new Date(thisMonday - (7 - i) * DAY_MS).toISOString().slice(0, 10),
  );
  return { start: ymds[0] ?? today, days: ymds.map((ymd) => zonedMidnight(ymd, timezone)) };
}

/** Date du calendrier de `date` dans le fuseau, `AAAA-MM-JJ`. */
function localDate(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Instant UTC de minuit, le jour `ymd`, dans le fuseau. */
function zonedMidnight(ymd: string, timezone: string): Date {
  const utcMidnight = Date.parse(`${ymd}T00:00:00Z`);
  // Décalage du fuseau à cet instant, appliqué deux fois pour tomber juste près d'un changement d'heure.
  let guess = utcMidnight;
  for (let i = 0; i < 2; i++) guess = utcMidnight - offsetMs(new Date(guess), timezone);
  return new Date(guess);
}

/** Décalage du fuseau par rapport à UTC à l'instant `date`, en millisecondes. */
function offsetMs(date: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}
