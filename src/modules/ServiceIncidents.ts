import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask } from '../core/Module.js';
import { formatIncidentOpened, formatIncidentResolved } from '../format/incidents.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { StateStore } from '../services/StateStore.js';
import {
  STATUS_ID,
  STATUS_PAGES,
  STATUS_SERVICES,
  type StatusIncident,
  type StatusPageClient,
  type StatusService,
} from '../services/StatusPageClient.js';

/**
 * Composants suivis, par id de composant dans `summary.json` (relevés le 2026-12-26 dans
 * `/api/v2/summary.json` et, pour Vercel, `/api/v2/components.json`). Les noms ne sont pas uniques
 * (Vercel a deux `Builds`) : seul l'id compte. Les fixtures de test contiennent chacun de ces ids.
 */
export const TRACKED_COMPONENTS: Readonly<Record<StatusService, ReadonlySet<string>>> = {
  github: new Set([
    'brv1bkgrwx7q', // API Requests
    'br0l2tvcx85d', // Actions
  ]),
  discord: new Set([
    'rhznvxg4v7yh', // API
    'x7rnz0t7dpnp', // Gateway
  ]),
  vercel: new Set([
    '7ckq6xr6nsbv', // Builds, groupe Build & Deploy (pas pgvldl1nj3pn, Builds de Secure Compute)
    'hpqj1ys9gr78', // Git Integrations, groupe CI/CD
    'kgcsn9c73xzf', // Functions
    'bc3cl3q4jn9m', // TLS Certificates
    '4byczsw70cgb', // DNS
    'b6cvk63t98ky', // CDN : CDG1 - Paris, France, Europe
    'zwrthypbz06f', // CDN : FRA1 - Frankfurt, Germany, Europe
    'cbf3fnqspspp', // CDN : LHR1 - London, UK
    'lb2cgptkdw9b', // CDN : DUB1 - Dublin, Ireland
    'k8z1d2ll8hb3', // CDN : ARN1 - Stockholm, Sweden
  ]),
};

/** Cron par défaut de `INCIDENTS_CRON` (câblé dans `config.ts` par le ticket #37). */
export const DEFAULT_INCIDENTS_CRON = '*/15 * * * *';

export interface ServiceIncidentsConfig {
  readonly cron: string;
}

/** Clé de `state.json` par service : ids des incidents déjà signalés (tableau JSON). */
export function incidentsStateKey(service: StatusService): string {
  return `reportedIncidents.${service}`;
}

export interface ServiceIncidentsDeps {
  readonly statusPages: StatusPageClient;
  readonly messenger: OwnerMessenger;
  readonly state: StateStore;
  readonly config: ServiceIncidentsConfig;
  readonly logger: Logger;
}

/**
 * Toutes les `INCIDENTS_CRON`, lit les pages de statut de GitHub, Discord et Vercel. Un incident qui
 * touche un composant suivi donne un DM à sa première apparition, puis un DM quand il n'est plus
 * dans les incidents non résolus. Une page illisible est journalisée (service et code), sans DM,
 * et son état ne bouge pas. Un échec d'écriture de l'état est journalisé : les ids restent en
 * mémoire (pas de DM en double) et l'écriture est retentée au tour suivant.
 */
export class ServiceIncidents implements Module {
  public readonly name = 'service-incidents';
  public readonly tasks: readonly ScheduledTask[];
  private readonly statusPages: StatusPageClient;
  private readonly messenger: OwnerMessenger;
  private readonly state: StateStore;
  private readonly logger: Logger;
  /** Titres des incidents signalés par ce processus, pour le DM de résolution. */
  private readonly titles = new Map<string, string>();
  /**
   * Ids signalés, par service, gardés en mémoire après la première lecture de l'état : un échec
   * d'écriture ne fait pas renvoyer le même DM au tour suivant.
   */
  private readonly reported = new Map<StatusService, ReadonlySet<string>>();
  /** Services dont l'état en mémoire n'a pas pu être écrit : nouvel essai au tour suivant. */
  private readonly unsaved = new Set<StatusService>();

  public constructor(deps: ServiceIncidentsDeps) {
    this.statusPages = deps.statusPages;
    this.messenger = deps.messenger;
    this.state = deps.state;
    this.logger = deps.logger;
    this.tasks = [{ name: 'check', cron: deps.config.cron, run: () => this.check() }];
  }

  public async check(): Promise<void> {
    for (const service of STATUS_SERVICES) await this.checkService(service);
  }

  private async checkService(service: StatusService): Promise<void> {
    let incidents: StatusIncident[];
    try {
      incidents = await this.statusPages.listUnresolved(service);
    } catch (error) {
      this.logger.warn('page de statut illisible', {
        service,
        code: errorCode(error) ?? 'inconnu',
      });
      return;
    }
    const reported = this.reported.get(service) ?? (await this.load(service));
    if (reported === undefined) return;

    const tracked = TRACKED_COMPONENTS[service];
    const open = new Set(incidents.map((i) => i.id));
    const next = new Set(reported);

    for (const id of reported) {
      if (open.has(id)) continue;
      const link = `${STATUS_PAGES[service]}/incidents/${id}`;
      if (await this.send(service, formatIncidentResolved(service, link, this.titles.get(id)))) {
        next.delete(id);
        this.titles.delete(id);
      }
    }
    for (const incident of incidents) {
      if (next.has(incident.id) || !incident.components.some((c) => tracked.has(c))) continue;
      if (await this.send(service, formatIncidentOpened(service, incident))) {
        next.add(incident.id);
        this.titles.set(incident.id, incident.name);
      }
    }

    this.reported.set(service, next);
    if (!sameSet(next, reported) || this.unsaved.has(service)) await this.save(service, next);
  }

  /** Ids déjà signalés ; `undefined` si l'état n'a pas pu être lu (rien n'est fait ce tour-ci). */
  private async load(service: StatusService): Promise<Set<string> | undefined> {
    let value: string | undefined;
    try {
      value = await this.state.get(incidentsStateKey(service));
    } catch (error) {
      this.logger.error('état des incidents illisible, tour sauté', {
        service,
        code: errorCode(error) ?? 'inconnu',
      });
      return undefined;
    }
    if (value === undefined) return new Set();
    try {
      const parsed: unknown = JSON.parse(value);
      if (
        Array.isArray(parsed) &&
        parsed.every((id) => typeof id === 'string' && STATUS_ID.test(id))
      ) {
        return new Set(parsed as string[]);
      }
    } catch {
      // Traité ci-dessous.
    }
    this.logger.warn('état des incidents invalide, traité comme vide', { service });
    return new Set();
  }

  private async save(service: StatusService, ids: ReadonlySet<string>): Promise<void> {
    try {
      await this.state.set(incidentsStateKey(service), JSON.stringify([...ids].sort()));
      this.unsaved.delete(service);
    } catch (error) {
      this.unsaved.add(service);
      this.logger.error("échec de l'enregistrement des incidents, gardés en mémoire", {
        service,
        code: errorCode(error) ?? 'inconnu',
      });
    }
  }

  /** Envoie un DM ; renvoie `false` (journalisé) s'il n'est pas parti : il sera retenté. */
  private async send(service: StatusService, text: string): Promise<boolean> {
    try {
      await this.messenger.send(text);
      return true;
    } catch (error) {
      this.logger.error("échec du DM d'incident", { service, code: errorCode(error) ?? 'inconnu' });
      return false;
    }
  }
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((x) => b.has(x));
}
