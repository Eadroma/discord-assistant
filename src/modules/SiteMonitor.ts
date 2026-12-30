import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import {
  formatListDown,
  formatListRecovered,
  formatSiteDown,
  formatSiteRecovered,
} from '../format/sites.js';
import { COUNTER, localDay, type DailyCounters } from '../services/DailyCounters.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { Outage, SiteCheck, UptimeStore } from '../services/UptimeStore.js';
import type { StateStore } from '../services/StateStore.js';
import {
  hostProblem,
  MAX_SITES,
  parseStatus,
  type Site,
  type SiteList,
  type SiteProber,
  type StatusClient,
} from '../services/StatusClient.js';

export interface SiteMonitorConfig {
  /** Fréquence des passages (`SITES_CRON`, `*\/5 * * * *` par défaut). */
  readonly cron: string;
  /** Fuseau des heures affichées. */
  readonly timezone: string;
}

export interface SiteMonitorDeps {
  readonly status: StatusClient;
  readonly prober: SiteProber;
  readonly messenger: OwnerMessenger;
  readonly state: StateStore;
  readonly config: SiteMonitorConfig;
  readonly logger: Logger;
  readonly now?: () => Date;
  /** Compteurs du bilan de la semaine (#32) ; absent = rien n'est compté. */
  readonly counters?: DailyCounters | undefined;
  /** Historique Upstash lu par eadroma-dev (#40) ; absent = rien n'est écrit. */
  readonly uptime?: UptimeStore | undefined;
}

export const DEFAULT_SITES_CRON = '*/5 * * * *';
/** Échecs de suite avant le DM « en panne ». */
export const FAILURES_BEFORE_ALERT = 2;
/** Passages de suite sans liste lisible avant le DM « liste illisible ». */
export const LIST_FAILURES_BEFORE_ALERT = 3;
/** Clés de `StateStore` : dernière liste connue, état de sa lecture, puis état de chaque site. */
export const LIST_KEY = 'sites:list';
export const LIST_STATE_KEY = 'sites:listState';
export const STATE_KEY = 'sites:state';

/** État d'un site entre deux passages (et deux démarrages). */
interface SiteState {
  failures: number;
  /** Premier échec de la série en cours (ISO), `undefined` si le site va bien. */
  downSince: string | undefined;
  /** DM « en panne » envoyé pour cette série. */
  alerted: boolean;
  /**
   * DM « rétabli » à renvoyer : il a raté au premier succès. Vaut le début (ISO) de la panne
   * signalée, pour la durée du DM. La série d'échecs, elle, est close à ce succès (`failures`,
   * `downSince` et `alerted` repartent de zéro) : une nouvelle panne avant le renvoi est une
   * nouvelle série, écrite à part dans l'historique, sans second DM « en panne ». Absent sinon.
   */
  recoveryPending?: string;
}

/**
 * Surveille les sites listés par `/api/status` : DM « en panne » après
 * {@link FAILURES_BEFORE_ALERT} échecs de suite (une seule fois par panne), puis DM « rétabli »
 * avec la durée. Même principe pour la liste elle-même : un DM après
 * {@link LIST_FAILURES_BEFORE_ALERT} passages de suite sans pouvoir la lire, puis un DM « rétablie ».
 * L'état est gardé dans `StateStore` : un redémarrage ne renvoie pas une alerte.
 */
export class SiteMonitor implements Module {
  public readonly name = 'sites';
  public readonly tasks: readonly ScheduledTask[];
  private readonly status: StatusClient;
  private readonly prober: SiteProber;
  private readonly messenger: OwnerMessenger;
  private readonly state: StateStore;
  private readonly timezone: string;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly counters: DailyCounters | undefined;
  private readonly uptime: UptimeStore | undefined;
  private running = false;
  /** Lecture de la liste : lue une fois dans `StateStore`, puis la mémoire fait référence. */
  private listState: SiteState | undefined;

  public constructor(deps: SiteMonitorDeps) {
    this.status = deps.status;
    this.prober = deps.prober;
    this.messenger = deps.messenger;
    this.state = deps.state;
    this.timezone = deps.config.timezone;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.counters = deps.counters;
    this.uptime = deps.uptime;
    this.tasks = [{ name: 'check', cron: deps.config.cron, run: () => this.tick() }];
  }

  /** Un passage, sauf si le précédent tourne encore (il est alors ignoré). */
  public async tick(): Promise<void> {
    if (this.running) {
      this.logger.warn('passage précédent en cours, passage ignoré');
      return;
    }
    this.running = true;
    try {
      await this.check();
    } finally {
      this.running = false;
    }
  }

  private async check(): Promise<void> {
    const sites = (await this.sites()).filter((site) => {
      const problem = hostProblem(site.host);
      if (problem === undefined) return true;
      // Jamais la valeur de l'hôte : seulement l'id (forme sûre) et la raison.
      this.logger.warn('hôte refusé, site ignoré', { site: site.id, code: problem });
      return false;
    });

    const before = await this.readStates();
    const after = new Map<string, SiteState>();
    const results = await Promise.all(sites.map((site) => this.prober.probe(site.host)));
    const now = this.now();
    const outages: Outage[] = [];

    for (const [i, site] of sites.entries()) {
      const result = results[i];
      if (result === undefined) continue;
      const previous = before.get(site.id) ?? {
        failures: 0,
        downSince: undefined,
        alerted: false,
      };
      after.set(
        site.id,
        result.ok
          ? await this.onSuccess(site, previous, now, outages)
          : await this.onFailure(site, previous, now, result.code),
      );
    }
    // Un site absent de la liste perd son état, sans DM.
    await this.writeStates(after);
    await this.count(sites, results, now);
    await this.recordUptime(sites, results, now, outages);
  }

  /**
   * Historique Upstash (jour UTC) : une vérification par site sondé, un succès s'il a répondu, et
   * les pannes finies à ce passage. Mêmes règles que {@link count} (passage ignoré ou hôte refusé :
   * rien). Un échec est journalisé avec son code seulement ; l'alerte est déjà partie, et le
   * passage suivant écrira normalement (ce passage-ci est perdu pour l'historique).
   */
  private async recordUptime(
    sites: readonly Site[],
    results: readonly ({ ok: boolean } | undefined)[],
    now: Date,
    outages: readonly Outage[],
  ): Promise<void> {
    if (this.uptime === undefined) return;
    const checks: SiteCheck[] = [];
    for (const [i, site] of sites.entries()) {
      const result = results[i];
      if (result !== undefined) checks.push({ siteId: site.id, ok: result.ok });
    }
    try {
      await this.uptime.record(now, checks, outages);
    } catch (error) {
      this.logger.warn('historique de disponibilité non enregistré', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  /**
   * Compteurs du jour (fuseau `TZ`) pour la disponibilité de la semaine : une vérification par
   * site sondé, et un succès s'il a répondu. Un passage ignoré (le précédent tournait encore) ou un
   * hôte refusé ne compte pas. Une seule écriture par passage. Clés par id de site (forme sûre) ; un échec est journalisé (code
   * seul) et n'arrête pas la surveillance.
   */
  private async count(
    sites: readonly Site[],
    results: readonly ({ ok: boolean } | undefined)[],
    now: Date,
  ): Promise<void> {
    if (this.counters === undefined) return;
    const counts: Record<string, number> = {};
    const add = (key: string) => {
      counts[key] = (counts[key] ?? 0) + 1;
    };
    for (const [i, site] of sites.entries()) {
      const result = results[i];
      if (result === undefined) continue;
      add(`${COUNTER.siteChecksPrefix}${site.id}`);
      if (result.ok) add(`${COUNTER.siteUpPrefix}${site.id}`);
    }
    try {
      await this.counters.incrementAll(localDay(now, this.timezone), counts);
    } catch (error) {
      this.logger.warn('compteurs de disponibilité non enregistrés', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  /**
   * Succès : la série d'échecs se ferme toujours ici. Si c'était une panne (au moins
   * {@link FAILURES_BEFORE_ALERT} échecs de suite), elle est ajoutée à `outages` (premier échec →
   * ce passage) ; la série étant close, elle ne peut pas l'être deux fois. Puis le DM « rétabli »
   * part si une alerte est ouverte (celle de cette série, ou un DM raté plus tôt).
   */
  private async onSuccess(
    site: Site,
    previous: SiteState,
    now: Date,
    outages: Outage[],
  ): Promise<SiteState> {
    const healthy: SiteState = { failures: 0, downSince: undefined, alerted: false };
    const wasDown = previous.alerted || previous.failures >= FAILURES_BEFORE_ALERT;
    if (wasDown && previous.downSince !== undefined) {
      outages.push({ siteId: site.id, start: new Date(previous.downSince), end: now });
    }
    // Début de l'alerte ouverte : un « rétabli » à renvoyer garde le début de la panne signalée.
    const alertSince =
      previous.recoveryPending ?? (previous.alerted ? previous.downSince : undefined);
    if (alertSince === undefined && !previous.alerted) return healthy;
    const since = alertSince === undefined ? now : new Date(alertSince);
    const sent = await this.send(site, formatSiteRecovered(site, now.getTime() - since.getTime()));
    if (sent) this.logger.info('site rétabli', { site: site.id });
    // DM raté : il repartira au prochain succès ; la série, elle, est close (et déjà écrite).
    return sent ? healthy : { ...healthy, recoveryPending: since.toISOString() };
  }

  private async onFailure(
    site: Site,
    previous: SiteState,
    now: Date,
    code: string,
  ): Promise<SiteState> {
    const next: SiteState = {
      failures: previous.failures + 1,
      downSince: previous.downSince ?? now.toISOString(),
      alerted: previous.alerted,
      ...(previous.recoveryPending === undefined
        ? {}
        : { recoveryPending: previous.recoveryPending }),
    };
    this.logger.info('échec du site', {
      site: site.id,
      code: errorCode({ code }) ?? 'erreur',
      failures: next.failures,
    });
    // Une alerte encore ouverte (« rétabli » à renvoyer) ne donne pas un second DM « en panne ».
    if (next.alerted || next.recoveryPending !== undefined) return next;
    if (next.failures < FAILURES_BEFORE_ALERT) return next;
    const since = new Date(next.downSince ?? now.toISOString());
    const sent = await this.send(site, formatSiteDown(site, since, this.timezone));
    if (sent) this.logger.warn('site en panne', { site: site.id });
    return { ...next, alerted: sent };
  }

  private async send(site: Site, text: string): Promise<boolean> {
    try {
      await this.messenger.send(text);
      return true;
    } catch (error) {
      this.logger.error('échec du DM de site', {
        site: site.id,
        code: errorCode(error) ?? 'erreur',
      });
      return false;
    }
  }

  /**
   * Liste de la route ; si elle échoue, la dernière liste connue (journalisée ; DM au
   * {@link LIST_FAILURES_BEFORE_ALERT}e échec de suite, voir {@link onListFailure}). Une liste
   * fraîche est sondée même si elle ne peut pas être mémorisée (échec journalisé à part).
   */
  private async sites(): Promise<Site[]> {
    let list: SiteList;
    try {
      list = await this.status.listSites();
    } catch (error) {
      const last = await this.lastKnown();
      this.logger.warn('liste des sites indisponible, dernière liste connue utilisée', {
        code: errorCode(error) ?? 'erreur',
        sites: last.length,
      });
      await this.onListFailure(errorCode(error) ?? 'erreur', last.length);
      return last;
    }
    await this.onListSuccess();
    if (list.truncated) {
      this.logger.warn('liste des sites tronquée', { code: 'sites-truncated', max: MAX_SITES });
    }
    try {
      await this.state.set(LIST_KEY, JSON.stringify({ sites: list.sites }));
    } catch (error) {
      this.logger.error("échec de l'écriture de la liste des sites", {
        code: errorCode(error) ?? 'erreur',
      });
    }
    return list.sites;
  }

  /** Échec de lecture de la liste : un seul DM par série ; raté, il repart au passage suivant. */
  private async onListFailure(code: string, known: number): Promise<void> {
    const previous = await this.readListState();
    const downSince = previous.downSince ?? this.now().toISOString();
    const next: SiteState = {
      failures: previous.failures + 1,
      downSince,
      alerted: previous.alerted,
    };
    if (!next.alerted && next.failures >= LIST_FAILURES_BEFORE_ALERT) {
      next.alerted = await this.sendList(
        formatListDown({
          failures: next.failures,
          code,
          since: new Date(downSince),
          timezone: this.timezone,
          known,
        }),
      );
    }
    await this.writeListState(next);
  }

  /** Liste lue : la série se ferme. Un DM « rétablie » raté la garde ouverte, et repart ensuite. */
  private async onListSuccess(): Promise<void> {
    const previous = await this.readListState();
    if (previous.failures === 0) return;
    if (previous.alerted) {
      const now = this.now();
      const since = previous.downSince === undefined ? now : new Date(previous.downSince);
      if (!(await this.sendList(formatListRecovered(now.getTime() - since.getTime())))) return;
    }
    await this.writeListState({ failures: 0, downSince: undefined, alerted: false });
  }

  private async sendList(text: string): Promise<boolean> {
    try {
      await this.messenger.send(text);
      return true;
    } catch (error) {
      this.logger.error('échec du DM de la liste des sites', {
        code: errorCode(error) ?? 'erreur',
      });
      return false;
    }
  }

  private async readListState(): Promise<SiteState> {
    if (this.listState !== undefined) return this.listState;
    let stored: SiteState | undefined;
    try {
      stored = toSiteState(JSON.parse((await this.state.get(LIST_STATE_KEY)) ?? 'null'));
    } catch {
      this.logger.warn('état de la liste des sites illisible, repart de zéro');
    }
    this.listState = stored ?? { failures: 0, downSince: undefined, alerted: false };
    return this.listState;
  }

  private async writeListState(next: SiteState): Promise<void> {
    this.listState = next;
    try {
      await this.state.set(LIST_STATE_KEY, JSON.stringify(next));
    } catch (error) {
      this.logger.error("échec de l'écriture de l'état de la liste des sites", {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  private async lastKnown(): Promise<Site[]> {
    try {
      const raw = await this.state.get(LIST_KEY);
      if (raw === undefined) return [];
      return parseStatus(JSON.parse(raw))?.sites ?? [];
    } catch {
      return [];
    }
  }

  private async readStates(): Promise<Map<string, SiteState>> {
    const states = new Map<string, SiteState>();
    const raw = await this.state.get(STATE_KEY);
    if (raw === undefined) return states;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.logger.warn('état des sites illisible, repart de zéro');
      return states;
    }
    if (typeof parsed !== 'object' || parsed === null) return states;
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const state = toSiteState(value);
      if (state !== undefined) states.set(id, state);
    }
    return states;
  }

  private async writeStates(states: Map<string, SiteState>): Promise<void> {
    try {
      await this.state.set(STATE_KEY, JSON.stringify(Object.fromEntries(states)));
    } catch (error) {
      this.logger.error("échec de l'écriture de l'état des sites", {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }
}

function toSiteState(value: unknown): SiteState | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { failures, downSince, alerted, recoveryPending } = value as Record<string, unknown>;
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0) return undefined;
  if (
    downSince !== undefined &&
    (typeof downSince !== 'string' || Number.isNaN(Date.parse(downSince)))
  ) {
    return undefined;
  }
  const state: SiteState = { failures, downSince, alerted: alerted === true };
  return typeof recoveryPending === 'string' && !Number.isNaN(Date.parse(recoveryPending))
    ? { ...state, recoveryPending }
    : state;
}
