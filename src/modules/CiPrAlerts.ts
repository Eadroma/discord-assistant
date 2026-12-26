import { ConfigError } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatCiFailure, formatPrReady } from '../format/alerts.js';
import type { ChannelMessenger } from '../services/ChannelMessenger.js';
import { GitHubError, type GitHubHttp } from '../services/GitHubHttp.js';
import type { OpenPullRequest, PullRequestClient } from '../services/PullRequestClient.js';
import type { StateStore } from '../services/StateStore.js';

export interface CiPrAlertsConfig {
  /** Salon des alertes (`ALERTS_CHANNEL_ID`). */
  readonly channelId: string;
  /** Dépôts surveillés, `propriétaire/nom` (`ALERTS_REPOS`), {@link MAX_REPOS} au plus. */
  readonly repos: readonly string[];
  /** Fréquence d'interrogation, chaque minute par défaut. */
  readonly cron?: string;
}

export interface CiPrAlertsDeps {
  readonly pullRequests: PullRequestClient;
  /** Lecture des runs de CI de `main`. */
  readonly github: Pick<GitHubHttp, 'get'>;
  readonly channel: ChannelMessenger;
  readonly state: StateStore;
  readonly config: CiPrAlertsConfig;
  readonly logger: Logger;
}

export const DEFAULT_ALERTS_CRON = '* * * * *';
/** Dépôts au plus : avec {@link MAX_PRS_PER_TICK}, le quota de 5 000 requêtes par heure tient. */
export const MAX_REPOS = 10;
/** PR dont le statut est lu à chaque passage (4 requêtes chacune au moins), à tour de rôle. */
export const MAX_PRS_PER_TICK = 8;
/** Runs de `main` lus par dépôt et par passage. */
export const RUNS_PER_PAGE = 10;
/** Ids de runs en échec mémorisés par dépôt. */
const MAX_SEEN_RUNS = 50;

/** Clés de `state.json`. */
export const RUNS_KEY = 'ciPrAlertsRuns';
export const PRS_KEY = 'ciPrAlertsPrs';

/** Code levé par `start()` si la config ne convient pas (le Bot désactive alors le module). */
export const CONFIG_CODE = 'ALERTS_REPOS';
export const CHANNEL_CODE = 'ALERTS_CHANNEL_ID';

const REPO = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;
const SHA = /^[0-9a-f]{40}$/;
const SNOWFLAKE = /^\d{17,20}$/;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

/** Run de CI terminé en échec sur `main`, lu et validé. */
interface FailedRun {
  readonly id: number;
  readonly sha: string;
  readonly message: string;
  readonly workflow: string;
}

/**
 * Alertes dans un salon dédié, interrogées chaque minute (pas de webhook) :
 * - CI en échec sur `main` d'un dépôt de `ALERTS_REPOS` : un message par run, jamais deux ;
 * - PR prête (CI verte et aucun changement demandé) : un message par tête ; un nouveau seulement
 *   si la tête change puis redevient prête.
 * Les alertes envoyées sont mémorisées dans `StateStore`. Les journaux ne contiennent que des
 * compteurs et des codes : ni dépôt (il peut être privé), ni titre, ni commit.
 */
export class CiPrAlerts implements Module {
  public readonly name = 'ci-pr-alerts';
  public readonly tasks: readonly ScheduledTask[];
  private readonly pullRequests: PullRequestClient;
  private readonly github: Pick<GitHubHttp, 'get'>;
  private readonly channel: ChannelMessenger;
  private readonly state: StateStore;
  private readonly channelId: string;
  private readonly repos: readonly string[];
  private readonly logger: Logger;
  private running = false;
  /** Rang de la prochaine PR à lire (tour de rôle au-delà de {@link MAX_PRS_PER_TICK}). */
  private cursor = 0;
  /** Code de la dernière erreur d'envoi journalisée : une erreur répétée n'est écrite qu'une fois. */
  private lastSendError: string | undefined;

  public constructor(deps: CiPrAlertsDeps) {
    this.pullRequests = deps.pullRequests;
    this.github = deps.github;
    this.channel = deps.channel;
    this.state = deps.state;
    this.channelId = deps.config.channelId;
    this.repos = deps.config.repos;
    this.logger = deps.logger;
    this.tasks = [
      { name: 'poll', cron: deps.config.cron ?? DEFAULT_ALERTS_CRON, run: () => this.tick() },
    ];
  }

  /** Refuse une config invalide : le Bot désactive le module (BotHealth le signale). */
  public start(): Promise<void> {
    const reposOk =
      this.repos.length > 0 &&
      this.repos.length <= MAX_REPOS &&
      this.repos.every((repo) => REPO.test(repo));
    if (!reposOk) {
      return Promise.reject(
        new ConfigError(
          CONFIG_CODE,
          `${CONFIG_CODE} : 1 à ${String(MAX_REPOS)} dépôts propriétaire/nom`,
        ),
      );
    }
    if (!SNOWFLAKE.test(this.channelId)) {
      return Promise.reject(
        new ConfigError(CHANNEL_CODE, `${CHANNEL_CODE} doit être un id Discord`),
      );
    }
    return Promise.resolve();
  }

  /** Un passage, sauf si le précédent tourne encore (il est alors ignoré). */
  public async tick(): Promise<void> {
    if (this.running) {
      this.logger.warn('passage précédent en cours, passage ignoré');
      return;
    }
    this.running = true;
    try {
      await this.checkRuns();
      await this.checkPullRequests();
    } finally {
      this.running = false;
    }
  }

  private async checkRuns(): Promise<void> {
    const seen = await this.readJson(RUNS_KEY);
    let changed = false;
    for (const repo of this.repos) {
      let runs: FailedRun[];
      try {
        runs = await this.failedRuns(repo);
      } catch (error) {
        this.logger.warn('runs de CI indisponibles', { code: errorCode(error) ?? 'erreur' });
        continue;
      }
      const known = numbers(seen[repo]);
      if (known === undefined) {
        // Premier passage pour ce dépôt : les échecs déjà présents servent de base, sans alerte.
        seen[repo] = runs.map((run) => run.id).slice(0, MAX_SEEN_RUNS);
        changed = true;
        continue;
      }
      // Du plus ancien au plus récent.
      for (const run of [...runs].reverse()) {
        if (known.includes(run.id)) continue;
        const sent = await this.send(
          formatCiFailure({
            repo,
            runId: run.id,
            sha: run.sha,
            message: run.message,
            workflow: run.workflow,
          }),
        );
        if (!sent) break;
        known.unshift(run.id);
        seen[repo] = known.slice(0, MAX_SEEN_RUNS);
        changed = true;
        this.logger.info('alerte CI envoyée');
      }
    }
    if (changed) await this.writeJson(RUNS_KEY, seen);
  }

  /** Derniers runs terminés en échec sur `main`, du plus récent au plus ancien. */
  private async failedRuns(repo: string): Promise<FailedRun[]> {
    const [owner = '', name = ''] = repo.split('/');
    const body = await this.github.get(
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs` +
        `?branch=main&exclude_pull_requests=true&per_page=${String(RUNS_PER_PAGE)}`,
    );
    if (!isRecord(body) || !Array.isArray(body.workflow_runs)) {
      throw new GitHubError('invalid-response');
    }
    return (body.workflow_runs as unknown[]).flatMap((raw) => {
      const run = parseRun(raw);
      return run === undefined ? [] : [run];
    });
  }

  private async checkPullRequests(): Promise<void> {
    let open: OpenPullRequest[];
    let truncated: boolean;
    try {
      const list = await this.pullRequests.listOpenPullRequests();
      const watched = new Set(this.repos.map((repo) => repo.toLowerCase()));
      open = list.pullRequests
        .filter((pr) => !pr.draft && watched.has(pr.repo.toLowerCase()))
        .sort((a, b) => key(a).localeCompare(key(b)));
      truncated = list.truncated;
    } catch (error) {
      this.logger.warn('PR ouvertes indisponibles', { code: errorCode(error) ?? 'erreur' });
      return;
    }

    const alerted = await this.readJson(PRS_KEY);
    const next: Record<string, unknown> = {};
    // Les PR qui ne sont plus ouvertes sont oubliées, sauf si la liste est incomplète.
    for (const pr of open) if (key(pr) in alerted) next[key(pr)] = alerted[key(pr)];
    if (truncated) Object.assign(next, alerted);

    for (const pr of this.batch(open)) {
      let ready: boolean;
      let headSha: string;
      try {
        const status = await this.pullRequests.getPullRequestStatus(pr.repo, pr.number);
        ready = status.ci === 'success' && !status.changesRequested;
        headSha = status.headSha;
      } catch (error) {
        this.logger.warn('statut de PR indisponible', { code: errorCode(error) ?? 'erreur' });
        continue;
      }
      if (!ready || next[key(pr)] === headSha) continue;
      const sent = await this.send(
        formatPrReady({ repo: pr.repo, number: pr.number, title: pr.title }),
      );
      if (!sent) continue;
      next[key(pr)] = headSha;
      this.logger.info('alerte PR prête envoyée');
    }
    if (JSON.stringify(next) !== JSON.stringify(alerted)) await this.writeJson(PRS_KEY, next);
  }

  /** Au plus {@link MAX_PRS_PER_TICK} PR, à tour de rôle d'un passage à l'autre. */
  private batch(open: OpenPullRequest[]): OpenPullRequest[] {
    if (open.length <= MAX_PRS_PER_TICK) return open;
    const start = this.cursor % open.length;
    this.cursor = start + MAX_PRS_PER_TICK;
    return [...open.slice(start), ...open.slice(0, start)].slice(0, MAX_PRS_PER_TICK);
  }

  /** Envoie dans le salon ; un échec est journalisé (une fois par code) et l'alerte reste à faire. */
  private async send(text: string): Promise<boolean> {
    try {
      await this.channel.send(this.channelId, text);
      this.lastSendError = undefined;
      return true;
    } catch (error) {
      const code = errorCode(error) ?? 'erreur';
      if (code !== this.lastSendError) {
        this.logger.error("échec de l'envoi dans le salon d'alertes", { code });
        this.lastSendError = code;
      }
      return false;
    }
  }

  private async readJson(stateKey: string): Promise<Record<string, unknown>> {
    try {
      const raw = await this.state.get(stateKey);
      const parsed: unknown = raw === undefined ? {} : JSON.parse(raw);
      // Sans prototype : une clé `__proto__` reste une donnée.
      return Object.assign(
        Object.create(null) as Record<string, unknown>,
        isRecord(parsed) ? parsed : {},
      );
    } catch {
      this.logger.warn('état des alertes illisible, repart de zéro');
      return Object.create(null) as Record<string, unknown>;
    }
  }

  private async writeJson(stateKey: string, value: Record<string, unknown>): Promise<void> {
    try {
      await this.state.set(stateKey, JSON.stringify(value));
    } catch (error) {
      this.logger.error("échec de l'écriture de l'état des alertes", {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }
}

function key(pr: { readonly repo: string; readonly number: number }): string {
  return `${pr.repo.toLowerCase()}#${String(pr.number)}`;
}

/** Run terminé en échec, ou `undefined` (en cours, réussi, annulé ou mal formé). */
function parseRun(raw: unknown): FailedRun | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, head_sha: sha, status, conclusion, name } = raw;
  if (status !== 'completed' || typeof conclusion !== 'string') return undefined;
  if (!FAILED_CONCLUSIONS.has(conclusion)) return undefined;
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return undefined;
  if (typeof sha !== 'string' || !SHA.test(sha)) return undefined;
  const commit = isRecord(raw.head_commit) ? raw.head_commit : {};
  const message = typeof commit.message === 'string' ? commit.message : '';
  return { id, sha, message, workflow: typeof name === 'string' ? name : '' };
}

function numbers(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return (value as unknown[]).filter((n): n is number => typeof n === 'number');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
