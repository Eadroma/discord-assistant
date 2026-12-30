import { MessageFlags, type ButtonInteraction } from 'discord.js';
import { ConfigError } from '../config.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ModuleButtons, ModuleEvents, ScheduledTask } from '../core/Module.js';
import {
  ALERTS_BUTTON_PREFIX,
  commitTitle,
  oneLine,
  parseAlertsCustomId,
} from '../format/alerts.js';
import type { ChannelIssue, ChannelMessenger } from '../services/ChannelMessenger.js';
import type { DailyAlerts } from '../services/DailyAlerts.js';
import { GitHubError, type GitHubHttp } from '../services/GitHubHttp.js';
import { REPO } from '../services/githubPatterns.js';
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
  /** Contrôle « salon privé » à la connexion ; les messages passent par `daily`. */
  readonly channel: Pick<ChannelMessenger, 'isPublic'>;
  /** Encadré des alertes du jour, dans ce même salon. */
  readonly daily: DailyAlerts;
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
/** Workflows rouges mémorisés par dépôt : au-delà, ceux dont l'échec est le plus ancien sont oubliés. */
export const MAX_RED_WORKFLOWS = 50;

/** Clés de `state.json`. */
export const RUNS_KEY = 'ciPrAlertsRuns';
export const PRS_KEY = 'ciPrAlertsPrs';
export const MAIN_KEY = 'ciPrAlertsMain';

/** Réponse à un clic sur un encadré qui n'est plus celui du jour. */
export const ARCHIVED = 'Ce récap est archivé.';

/** Code levé par `start()` si la config ne convient pas (le Bot désactive alors le module). */
export const CONFIG_CODE = 'ALERTS_REPOS';
export const CHANNEL_CODE = 'ALERTS_CHANNEL_ID';

const SHA = /^[0-9a-f]{40}$/;
const SNOWFLAKE = /^\d{17,20}$/;
const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

/** Valeur d'une PR dont la base n'est pas encore prise (premier passage). */
const PENDING_BASE = '';
/** Valeur d'une PR vue sans CI verte ou avec changements demandés, sans alerte. */
const NOT_GREEN = '-';

/** Run de CI terminé sur `main`, réussi ou en échec, lu et validé. */
interface MainRun {
  readonly id: number;
  readonly failed: boolean;
  /** Id du workflow, `0` s'il manque. */
  readonly workflowId: number;
  /** `run_attempt` s'il est un entier sûr ≥ 1 (Re-run), sinon `undefined`. */
  readonly attempt: number | undefined;
  readonly sha: string;
  readonly message: string;
  readonly workflow: string;
}

/** `main` d'un dépôt est rouge tant qu'un de ses workflows l'est. */
interface MainState {
  /** Workflows rouges : id du workflow → id de son dernier run en échec. */
  readonly red: Map<string, number>;
  /**
   * Passages au rouge pas encore notifiés : id du workflow (toujours présent dans `red`) → son nom,
   * coupé par {@link oneLine}, vide s'il est inconnu.
   */
  readonly notify: Map<string, string>;
}

/**
 * Alertes dans un salon dédié, interrogées chaque minute (pas de webhook). Elles s'ajoutent à
 * l'encadré du jour ({@link DailyAlerts}), que le propriétaire feuillette avec deux boutons :
 * - CI en échec sur `main` d'un dépôt de `ALERTS_REPOS` : une alerte par run, jamais deux ;
 * - retour au vert de `main` : une alerte, quand plus aucun workflow n'est rouge ;
 * - PR dont la CI est verte et sans changement demandé sur GitHub : une alerte par tête ; une
 *   nouvelle seulement si la tête change puis remplit de nouveau ces deux conditions.
 *
 * Seul le passage d'un workflow de `main` du vert au rouge donne un message séparé, donc une
 * notification ; ceux d'un même dépôt au même passage partent ensemble. Un workflow est rouge de
 * son échec jusqu'à la réussite du même run relancé ou d'un run plus récent du même workflow ; un
 * run annulé ou ignoré ne change rien. Chaque workflow a son état : qu'un autre soit déjà rouge, ou
 * repasse au vert, n'y change rien.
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
 * répéter une alerte tant que le processus tourne ; l'échec est journalisé une fois par code.
 * Après un redémarrage, seul l'état écrit compte.
 *
 * Les journaux ne contiennent que des compteurs et des codes : ni dépôt (il peut être privé), ni
 * titre, ni commit.
 */
export class CiPrAlerts implements Module {
  public readonly name = 'ci-pr-alerts';
  public readonly events: Partial<ModuleEvents>;
  public readonly tasks: readonly ScheduledTask[];
  public readonly buttons: ModuleButtons;
  private readonly pullRequests: PullRequestClient;
  private readonly github: Pick<GitHubHttp, 'get'>;
  private readonly channel: CiPrAlertsDeps['channel'];
  private readonly daily: DailyAlerts;
  private readonly state: StateStore;
  private readonly channelId: string;
  private readonly repos: readonly string[];
  private readonly logger: Logger;
  /** Contrôle du salon, lancé une seule fois par `channelIssue()`. Ne rejette jamais. */
  private channelCheck: Promise<ChannelIssue | undefined> | undefined;
  private running = false;
  /** Rang de la prochaine PR à lire (tour de rôle au-delà de {@link MAX_PRS_PER_TICK}). */
  private cursor = 0;
  /** Code de la dernière erreur d'écriture journalisée : une erreur répétée n'est écrite qu'une fois. */
  private lastWriteError: string | undefined;
  /** Runs déjà signalés (ou pris dans la base), par dépôt ; `undefined` avant le premier chargement. */
  private runsMemory: Map<string, string[]> | undefined;
  /** État de `main` par dépôt ; `undefined` avant le premier chargement. */
  private mainMemory: Map<string, MainState> | undefined;
  /** Tête signalée (ou prise dans la base) par PR ; `undefined` avant le premier chargement. */
  private prsMemory: Map<string, string> | undefined;
  /** Vrai tant que la base des PR reste à prendre (aucun état des PR au chargement). */
  private prsFresh = false;

  public constructor(deps: CiPrAlertsDeps) {
    this.pullRequests = deps.pullRequests;
    this.github = deps.github;
    this.channel = deps.channel;
    this.daily = deps.daily;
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
    this.buttons = {
      prefix: ALERTS_BUTTON_PREFIX,
      handle: (interaction) => this.turnPage(interaction),
    };
  }

  /**
   * Refuse une config invalide : le Bot désactive le module (BotHealth le signale). Efface ensuite
   * les alertes d'un jour passé, même si le salon se révèle public.
   */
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
    return this.daily.purge();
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
      if (await this.daily.sync()) await this.notifyRed();
    } finally {
      this.running = false;
    }
  }

  /** Clic sur un bouton : ne fait que changer la page de l'encadré du jour. */
  private async turnPage(interaction: ButtonInteraction): Promise<void> {
    await interaction.deferUpdate();
    const target = parseAlertsCustomId(interaction.customId);
    if (target === undefined) {
      throw Object.assign(new Error('bouton invalide'), { code: 'bouton-invalide' });
    }
    if (await this.daily.showPage(interaction.message.id, target.date, target.page)) return;
    await interaction.followUp({
      content: ARCHIVED,
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
  }

  /**
   * Un message par dépôt, qui nomme tous ses workflows à notifier. Après un échec, rien ne change :
   * ils repartent au passage suivant, avec ceux passés au rouge entre-temps.
   */
  private async notifyRed(): Promise<void> {
    const memory = await this.loadMain();
    for (const repo of this.repos) {
      const notify = memory.get(repo)?.notify;
      if (notify === undefined || notify.size === 0) continue;
      if (!(await this.daily.notifyMainRed(repo, [...notify.values()]))) continue;
      notify.clear();
      await this.write(MAIN_KEY, mainJson(memory));
      this.logger.info('passage de main au rouge notifié');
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
    const mains = await this.loadMain();
    const before = JSON.stringify(Object.fromEntries(memory));
    const mainsBefore = mainJson(mains);
    for (const repo of this.repos) {
      let runs: MainRun[];
      try {
        runs = await this.mainRuns(repo);
      } catch (error) {
        this.logger.warn('runs de CI indisponibles', { code: errorCode(error) ?? 'erreur' });
        continue;
      }
      const main = mains.get(repo) ?? emptyMain();
      mains.set(repo, main);
      const known = memory.get(repo);
      memory.set(repo, await this.applyRuns(repo, runs, main, known));
    }
    // `main` d'abord : si le processus s'arrête entre les deux, l'échec est relu, pas oublié.
    const mainsAfter = mainJson(mains);
    if (mainsAfter !== mainsBefore) await this.write(MAIN_KEY, mainsAfter);
    const after = JSON.stringify(Object.fromEntries(memory));
    if (after !== before) await this.write(RUNS_KEY, after);
  }

  /**
   * Met à jour `main` avec `runs`, du plus ancien au plus récent, et ajoute les alertes. Renvoie les
   * échecs connus. `known` absent : premier passage pour ce dépôt, les runs déjà présents servent de
   * base, sans alerte.
   */
  private async applyRuns(
    repo: string,
    runs: readonly MainRun[],
    main: MainState,
    known: readonly string[] | undefined,
  ): Promise<string[]> {
    const seen = [...(known ?? [])];
    for (const run of [...runs].sort((a, b) => a.id - b.id)) {
      const workflow = String(run.workflowId);
      const redRun = main.red.get(workflow);
      const alert = {
        repo,
        id: run.id,
        workflow: run.workflow,
        sha: run.sha.slice(0, 7),
        title: commitTitle(run.message),
      };
      if (!run.failed) {
        // Réussite plus ancienne que l'échec : le workflow reste rouge.
        if (redRun === undefined || run.id < redRun) continue;
        main.red.delete(workflow);
        main.notify.delete(workflow);
        if (main.red.size > 0 || known === undefined) continue;
        await this.daily.add({ kind: 'ci-green', ...alert });
        this.logger.info('alerte CI ajoutée (retour au vert)');
        continue;
      }
      const isNew = !seen.includes(runKey(run));
      // Échec déjà connu, suivi d'une réussite : il ne remet pas le workflow au rouge.
      const superseded = runs.some(
        (other) => !other.failed && other.workflowId === run.workflowId && other.id > run.id,
      );
      if (!isNew && superseded) continue;
      main.red.set(workflow, Math.max(redRun ?? 0, run.id));
      if (!isNew) continue;
      seen.unshift(runKey(run));
      if (known === undefined) continue;
      if (redRun === undefined) main.notify.set(workflow, oneLine(run.workflow));
      await this.daily.add({ kind: 'ci-red', ...alert });
      this.logger.info('alerte CI ajoutée');
    }
    trimRed(main);
    return seen.slice(0, MAX_SEEN_RUNS);
  }

  /** Derniers runs terminés de `main`, réussis ou en échec. */
  private async mainRuns(repo: string): Promise<MainRun[]> {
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
      await this.daily.add({
        kind: 'pr-green',
        repo: pr.repo,
        id: pr.number,
        title: commitTitle(pr.title),
      });
      memory.set(key(pr), headSha);
      this.logger.info('alerte PR ajoutée (CI verte, aucun changement demandé)');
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

  /** État de `main` des dépôts surveillés : lu une seule fois ; une entrée mal formée est ignorée. */
  private async loadMain(): Promise<Map<string, MainState>> {
    if (this.mainMemory === undefined) {
      const stored = await this.readJson(MAIN_KEY);
      this.mainMemory = new Map();
      for (const repo of this.repos) {
        const main = parseMain(stored?.[repo]);
        if (main !== undefined) this.mainMemory.set(repo, main);
      }
    }
    return this.mainMemory;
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

/** Run terminé, réussi ou en échec, ou `undefined` (en cours, annulé, ignoré ou mal formé). */
function parseRun(raw: unknown): MainRun | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, head_sha: sha, status, conclusion, name } = raw;
  if (status !== 'completed' || typeof conclusion !== 'string') return undefined;
  const failed = FAILED_CONCLUSIONS.has(conclusion);
  if (!failed && conclusion !== 'success') return undefined;
  if (!isId(id)) return undefined;
  if (typeof sha !== 'string' || !SHA.test(sha)) return undefined;
  const commit = isRecord(raw.head_commit) ? raw.head_commit : {};
  const message = typeof commit.message === 'string' ? commit.message : '';
  return {
    id,
    failed,
    workflowId: isId(raw.workflow_id) ? raw.workflow_id : 0,
    sha,
    attempt: isId(raw.run_attempt) ? raw.run_attempt : undefined,
    message,
    workflow: typeof name === 'string' ? name : '',
  };
}

function isId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function emptyMain(): MainState {
  return { red: new Map(), notify: new Map() };
}

/** Oublie les workflows dont l'échec est le plus ancien, au-delà de {@link MAX_RED_WORKFLOWS}. */
function trimRed({ red, notify }: MainState): void {
  const oldest = [...red].sort((a, b) => b[1] - a[1]).slice(MAX_RED_WORKFLOWS);
  for (const [workflow] of oldest) {
    red.delete(workflow);
    notify.delete(workflow);
  }
}

/**
 * État de `main` d'un dépôt relu de `state.json`, ou `undefined` s'il n'a pas la forme attendue.
 * Avant #94, `notify` était un booléen pour tout le dépôt : `true` donne une seule notification, sans
 * nom, portée par le workflow au run le plus récent ; `false`, aucune. Un nom qui n'est pas un texte devient vide : la notification part quand même.
 */
function parseMain(value: unknown): MainState | undefined {
  if (!isRecord(value) || !isRecord(value.red)) return undefined;
  const main = emptyMain();
  for (const [workflow, runId] of Object.entries(value.red)) {
    if (isWorkflowKey(workflow) && isId(runId)) main.red.set(workflow, runId);
  }
  trimRed(main);
  const { notify } = value;
  if (notify === true) {
    const [latest] = [...main.red].sort((a, b) => b[1] - a[1]);
    if (latest !== undefined) main.notify.set(latest[0], '');
  }
  if (!isRecord(notify)) return main;
  for (const workflow of main.red.keys()) {
    if (!Object.hasOwn(notify, workflow)) continue;
    const name = notify[workflow];
    main.notify.set(workflow, typeof name === 'string' ? oneLine(name) : '');
  }
  return main;
}

/** Id de workflow écrit par `String()`, ou `0` (id absent du run). */
function isWorkflowKey(text: string): boolean {
  const id = Number(text);
  return String(id) === text && (id === 0 || isId(id));
}

function mainJson(memory: ReadonlyMap<string, MainState>): string {
  return JSON.stringify(
    Object.fromEntries(
      [...memory].map(([repo, { red, notify }]) => [
        repo,
        { red: Object.fromEntries(red), notify: Object.fromEntries(notify) },
      ]),
    ),
  );
}

/**
 * Clé d'un run : son id, suivi de `:<tentative>` pour un Re-run (tentative ≥ 2). Un nouvel échec
 * du même run relancé donne donc une nouvelle alerte ; la première tentative garde l'id seul.
 */
function runKey(run: MainRun): string {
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
