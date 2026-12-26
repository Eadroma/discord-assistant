import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatSiteDown, formatSiteRecovered } from '../format/sites.js';
import { COUNTER, localDay, type DailyCounters } from '../services/DailyCounters.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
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
}

export const DEFAULT_SITES_CRON = '*/5 * * * *';
/** Échecs de suite avant le DM « en panne ». */
export const FAILURES_BEFORE_ALERT = 2;
/** Clés de `StateStore` : dernière liste connue, puis état de chaque site. */
export const LIST_KEY = 'sites:list';
export const STATE_KEY = 'sites:state';

/** État d'un site entre deux passages (et deux démarrages). */
interface SiteState {
  failures: number;
  /** Premier échec de la série en cours (ISO), `undefined` si le site va bien. */
  downSince: string | undefined;
  /** DM « en panne » envoyé pour cette série. */
  alerted: boolean;
}

/**
 * Surveille les sites listés par `/api/status` : DM « en panne » après
 * {@link FAILURES_BEFORE_ALERT} échecs de suite (une seule fois par panne), puis DM « rétabli »
 * avec la durée. L'état est gardé dans `StateStore` : un redémarrage ne renvoie pas une alerte.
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
  private running = false;

  public constructor(deps: SiteMonitorDeps) {
    this.status = deps.status;
    this.prober = deps.prober;
    this.messenger = deps.messenger;
    this.state = deps.state;
    this.timezone = deps.config.timezone;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.counters = deps.counters;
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
          ? await this.onSuccess(site, previous, now)
          : await this.onFailure(site, previous, now, result.code),
      );
    }
    // Un site absent de la liste perd son état, sans DM.
    await this.writeStates(after);
    await this.count(sites, results, now);
  }

  /**
   * Compteurs du jour (fuseau `TZ`) pour la disponibilité de la semaine : une vérification par
   * site sondé, et un succès s'il a répondu. Un passage ignoré (le précédent tournait encore) ou un
   * hôte refusé ne compte pas. Clés par id de site (forme sûre) ; un échec est journalisé (code
   * seul) et n'arrête pas la surveillance.
   */
  private async count(
    sites: readonly Site[],
    results: readonly ({ ok: boolean } | undefined)[],
    now: Date,
  ): Promise<void> {
    if (this.counters === undefined) return;
    const day = localDay(now, this.timezone);
    try {
      for (const [i, site] of sites.entries()) {
        const result = results[i];
        if (result === undefined) continue;
        await this.counters.increment(day, `${COUNTER.siteChecksPrefix}${site.id}`);
        if (result.ok) await this.counters.increment(day, `${COUNTER.siteUpPrefix}${site.id}`);
      }
    } catch (error) {
      this.logger.warn('compteurs de disponibilité non enregistrés', {
        code: errorCode(error) ?? 'erreur',
      });
    }
  }

  private async onSuccess(site: Site, previous: SiteState, now: Date): Promise<SiteState> {
    const healthy: SiteState = { failures: 0, downSince: undefined, alerted: false };
    if (!previous.alerted) return healthy;
    const since = previous.downSince === undefined ? now : new Date(previous.downSince);
    const sent = await this.send(site, formatSiteRecovered(site, now.getTime() - since.getTime()));
    if (sent) this.logger.info('site rétabli', { site: site.id });
    // DM raté : l'alerte reste ouverte, le « rétabli » repartira au prochain succès.
    return sent ? healthy : previous;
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
    };
    this.logger.info('échec du site', {
      site: site.id,
      code: errorCode({ code }) ?? 'erreur',
      failures: next.failures,
    });
    if (next.alerted || next.failures < FAILURES_BEFORE_ALERT) return next;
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
   * Liste de la route ; si elle échoue, la dernière liste connue (journalisée, sans DM). Une liste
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
      return last;
    }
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
  const { failures, downSince, alerted } = value as Record<string, unknown>;
  if (typeof failures !== 'number' || !Number.isInteger(failures) || failures < 0) return undefined;
  if (
    downSince !== undefined &&
    (typeof downSince !== 'string' || Number.isNaN(Date.parse(downSince)))
  ) {
    return undefined;
  }
  return { failures, downSince, alerted: alerted === true };
}
