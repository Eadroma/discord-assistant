import { ConfigError } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ModuleEvents, ScheduledTask } from '../core/Module.js';
import { formatCiFailure, formatPrGreen } from '../format/alerts.js';
import type { ChannelIssue, ChannelMessenger } from '../services/ChannelMessenger.js';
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

/** Valeur d'une PR dont la base n'est pas encore prise (premier passage). */
const PENDING_BASE = '';
/** Valeur d'une PR vue sans CI verte ou avec changements demandés, sans alerte envoyée. */
const NOT_GREEN = '-';

/** Run de CI terminé en échec sur `main`, lu et validé. */
interface FailedRun {
  readonly id: number;
  /** `run_attempt` s'il est un entier sûr ≥ 1 (Re-run), sinon `undefined`. */
  readonly attempt: number | undefined;
  readonly sha: string;
  readonly message: string;
  readonly workflow: string;
}

/**
 * Alertes dans un salon dédié, interrogées chaque minute (pas de webhook) :
 * - CI en échec sur `main` d'un dépôt de `ALERTS_REPOS` : un message par run, jamais deux ;
 * - PR dont la CI est verte et sans changement demandé sur GitHub : un message par tête ; un
 *   nouveau seulement si la tête change puis remplit de nouveau ces deux conditions.
 *
 * Salon privé obligatoire : à la connexion (`ready`), le module vérifie que `@everyone` ne voit pas
 * le salon. Avant ce contrôle, si le salon est public ou si la permission est illisible, aucun
 * passage n'a lieu (ni GitHub, ni état, ni envoi) jusqu'au prochain démarrage. Le contrôle ne peut
 * pas se faire dans `start()` : le client n'est pas encore connecté.
 *
 * Premier passage (aucun état, ou `state.json` perdu) : les runs en échec et les PR qui
 * remplissent déjà ces conditions servent de base, sans alerte. Seuls les échecs et les PR qui
 * les remplissent ensuite sont signalés.
 *
 * Mémoire : l'état est chargé une fois depuis `StateStore`, puis tenu en mémoire ; chaque passage
 * l'écrit si besoin. Si l'écriture échoue (droits, disque plein), la mémoire suffit pour ne jamais
 * renvoyer une alerte tant que le processus tourne ; l'échec est journalisé une fois par code.
 * Après un redémarrage, seul l'état écrit compte.
 *
 * Les journaux ne contiennent que des compteurs et des codes : ni dépôt (il peut être privé), ni
 * titre, ni commit.
 */
export class CiPrAlerts implements Module {
  public readonly name = 'ci-pr-alerts';
  public readonly events: Partial<ModuleEvents>;
  public readonly tasks: readonly ScheduledTask[];
  private readonly pullRequests: PullRequestClient;
  private readonly github: Pick<GitHubHttp, 'get'>;
  private readonly channel: ChannelMessenger;
  private readonly state: StateStore;
  private readonly channelId: string;
  private readonly repos: readonly string[];
  private readonly logger: Logger;
  /** Contrôle du salon, lancé une seule fois par `channelIssue()`. Ne rejette jamais. */
  private channelCheck: Promise<ChannelIssue | undefined> | undefined;
  private running = false;
  /** Rang de la prochaine PR à lire (tour de rôle au-delà de {@link MAX_PRS_PER_TICK}). */
  private cursor = 0;
  /** Code de la dernière erreur d'envoi journalisée : une erreur répétée n'est écrite qu'une fois. */
  private lastSendError: string | undefined;
  /** Même chose pour l'écriture de l'état. */
  private lastWriteError: string | undefined;
  /** Runs déjà signalés (ou pris dans la base), par dépôt ; `undefined` avant le premier chargement. */
  private runsMemory: Map<string, string[]> | undefined;
  /** Tête signalée (ou prise dans la base) par PR ; `undefined` avant le premier chargement. */
  private prsMemory: Map<string, string> | undefined;
  /** Vrai tant que la base des PR reste à prendre (aucun état des PR au chargement). */
  private prsFresh = false;

  public constructor(deps: CiPrAlertsDeps) {
    this.pullRequests = deps.pullRequests;
    this.github = deps.github;
    this.channel = deps.channel;
    this.state = deps.state;
    this.channelId = deps.config.channelId;
    this.repos = deps.config.repos;
    this.logger = deps.logger;
    this.events = {
      ready: async () => {
        await this.channelIssue();
      },
    };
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

  /**
   * Raison pour laquelle le module reste inactif, ou `undefined` si le salon est privé. Le premier
   * appel lance le contrôle, les suivants en partagent le résultat : l'ordre des `ready` de ce
   * module et de BotHealth n'a pas d'importance. À appeler une fois le client connecté.
   */
  public channelIssue(): Promise<ChannelIssue | undefined> {
    this.channelCheck ??= this.checkChannel();
    return this.channelCheck;
  }

  /**
   * Un passage, sauf si le salon n'est pas vérifié privé, ou si le passage précédent tourne encore
   * (il est alors ignoré).
   */
  public async tick(): Promise<void> {
    if (this.channelCheck === undefined || (await this.channelCheck) !== undefined) return;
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

  /** Toute erreur vaut « illisible » : dans le doute, le module reste inactif. */
  private async checkChannel(): Promise<ChannelIssue | undefined> {
    try {
      if (!(await this.channel.isPublic(this.channelId))) return undefined;
      this.logger.error("module inactif : salon d'alertes public", { code: 'salon-public' });
      return 'salon-public';
    } catch (error) {
      this.logger.error("module inactif : permissions du salon d'alertes illisibles", {
        code: errorCode(error) ?? 'erreur',
      });
      return 'salon-illisible';
    }
  }

  private async checkRuns(): Promise<void> {
    const memory = await this.loadRuns();
    const before = JSON.stringify(Object.fromEntries(memory));
    for (const repo of this.repos) {
      let runs: FailedRun[];
      try {
        runs = await this.failedRuns(repo);
      } catch (error) {
        this.logger.warn('runs de CI indisponibles', { code: errorCode(error) ?? 'erreur' });
        continue;
      }
      const known = memory.get(repo);
      if (known === undefined) {
        // Premier passage pour ce dépôt : les échecs déjà présents servent de base, sans alerte.
        memory.set(repo, runs.map(runKey).slice(0, MAX_SEEN_RUNS));
        continue;
      }
      // Du plus ancien au plus récent.
      for (const run of [...runs].reverse()) {
        if (known.includes(runKey(run))) continue;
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
        known.unshift(runKey(run));
        known.splice(MAX_SEEN_RUNS);
        this.logger.info('alerte CI envoyée');
      }
    }
    const after = JSON.stringify(Object.fromEntries(memory));
    if (after !== before) await this.write(RUNS_KEY, after);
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

    const memory = await this.loadPrs();
    const before = JSON.stringify(Object.fromEntries(memory));
    if (this.prsFresh) {
      // Premier passage : les PR ouvertes attendent leur base (prise sans alerte à leur lecture).
      for (const pr of open) memory.set(key(pr), PENDING_BASE);
      this.prsFresh = false;
    }
    // Les PR qui ne sont plus ouvertes sont oubliées, sauf si la liste est incomplète.
    if (!truncated) {
      const openKeys = new Set(open.map(key));
      for (const k of [...memory.keys()]) if (!openKeys.has(k)) memory.delete(k);
    }

    for (const pr of this.batch(open)) {
      let green: boolean;
      let headSha: string;
      try {
        const status = await this.pullRequests.getPullRequestStatus(pr.repo, pr.number);
        green = status.ci === 'success' && !status.changesRequested;
        headSha = status.headSha;
      } catch (error) {
        this.logger.warn('statut de PR indisponible', { code: errorCode(error) ?? 'erreur' });
        continue;
      }
      const previous = memory.get(key(pr));
      if (!green) {
        if (previous === PENDING_BASE) memory.set(key(pr), NOT_GREEN);
        continue;
      }
      if (previous === PENDING_BASE) {
        // Conditions déjà remplies au premier passage : base, sans alerte.
        memory.set(key(pr), headSha);
        continue;
      }
      if (previous === headSha) continue;
      const sent = await this.send(
        formatPrGreen({ repo: pr.repo, number: pr.number, title: pr.title }),
      );
      if (!sent) continue;
      memory.set(key(pr), headSha);
      this.logger.info('alerte PR envoyée (CI verte, aucun changement demandé)');
    }
    const after = JSON.stringify(Object.fromEntries(memory));
    if (after !== before) await this.write(PRS_KEY, after);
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

  /** Runs mémorisés : lus une seule fois depuis `StateStore`, puis tenus en mémoire. */
  private async loadRuns(): Promise<Map<string, string[]>> {
    if (this.runsMemory === undefined) {
      const stored = await this.readJson(RUNS_KEY);
      this.runsMemory = new Map();
      for (const [repo, value] of Object.entries(stored ?? {})) {
        const keys = runKeys(value);
        if (keys !== undefined) this.runsMemory.set(repo, keys);
      }
    }
    return this.runsMemory;
  }

  /** PR mémorisées : lues une seule fois ; sans état des PR, la base reste à prendre. */
  private async loadPrs(): Promise<Map<string, string>> {
    if (this.prsMemory === undefined) {
      const stored = await this.readJson(PRS_KEY);
      this.prsFresh = stored === undefined;
      this.prsMemory = new Map();
      for (const [k, value] of Object.entries(stored ?? {})) {
        if (typeof value === 'string') this.prsMemory.set(k, value);
      }
    }
    return this.prsMemory;
  }

  /** Objet JSON stocké sous `stateKey`, ou `undefined` s'il est absent ou illisible. */
  private async readJson(stateKey: string): Promise<Record<string, unknown> | undefined> {
    try {
      const raw = await this.state.get(stateKey);
      if (raw === undefined) return undefined;
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) throw new TypeError('forme');
      // Sans prototype : une clé `__proto__` reste une donnée.
      return Object.assign(Object.create(null) as Record<string, unknown>, parsed);
    } catch {
      this.logger.warn('état des alertes illisible, repart de zéro');
      return undefined;
    }
  }

  /** Écrit l'état ; un échec est journalisé une fois par code, la mémoire reste la référence. */
  private async write(stateKey: string, json: string): Promise<void> {
    try {
      await this.state.set(stateKey, json);
      this.lastWriteError = undefined;
    } catch (error) {
      const code = errorCode(error) ?? 'erreur';
      if (code !== this.lastWriteError) {
        this.logger.error("échec de l'écriture de l'état des alertes", { code });
        this.lastWriteError = code;
      }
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
  const { run_attempt: rawAttempt } = raw;
  const attempt =
    typeof rawAttempt === 'number' && Number.isSafeInteger(rawAttempt) && rawAttempt >= 1
      ? rawAttempt
      : undefined;
  return { id, sha, attempt, message, workflow: typeof name === 'string' ? name : '' };
}

/**
 * Clé d'un run : son id, suivi de `:<tentative>` pour un Re-run (tentative ≥ 2). Un nouvel échec
 * du même run relancé donne donc une nouvelle alerte ; la première tentative garde l'id seul.
 */
function runKey(run: FailedRun): string {
  return run.attempt !== undefined && run.attempt > 1
    ? `${String(run.id)}:${String(run.attempt)}`
    : String(run.id);
}

function runKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return (value as unknown[]).flatMap((k) =>
    typeof k === 'string' ? [k] : typeof k === 'number' ? [String(k)] : [],
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
