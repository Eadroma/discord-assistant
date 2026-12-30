import type { StateStore } from './StateStore.js';

/** Préfixe des clés de `StateStore` de ce service : une clé par jour, `weekly:YYYY-MM-DD`. */
export const DAY_KEY_PREFIX = 'weekly:';

/**
 * Noms des compteurs du bilan de la semaine, écrits par GitHubRecap, ContactNotifier et
 * SiteMonitor, lus par WeeklyReport (les modules ne s'importent pas entre eux).
 */
export const COUNTER = {
  commits: 'commits',
  mergedPrs: 'mergedPrs',
  /** Préfixe des commits par dépôt : `repo:<propriétaire/nom>` (jamais journalisé). */
  repoPrefix: 'repo:',
  contacts: 'contacts',
  /** Nouvelles étoiles reçues, lues par le récap quotidien (section « Sur tes dépôts »). */
  stars: 'stars',
  /** Préfixes par site : vérifications faites, et celles réussies (`siteChecks:<id>`). */
  siteChecksPrefix: 'siteChecks:',
  siteUpPrefix: 'siteUp:',
} as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Compteurs d'un jour : un nombre par nom (`commits`, `repo:<propriétaire/nom>`…). */
export type Counts = Readonly<Record<string, number>>;

/**
 * Jour du calendrier `YYYY-MM-DD` de `date` dans le fuseau `timezone` (pas en UTC : un récap de
 * 21 h à Paris tombe sur le bon jour). Année, mois et jour lus par `formatToParts`.
 */
export function localDay(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const part = (type: 'year' | 'month' | 'day') => parts.find((p) => p.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** `day` décalé de `offset` jours du calendrier (négatif = avant). */
export function addDays(day: string, offset: number): string {
  checkDay(day);
  return new Date(Date.parse(`${day}T00:00:00Z`) + offset * DAY_MS).toISOString().slice(0, 10);
}

/** Les `count` jours qui finissent à `last` inclus, du plus ancien au plus récent. */
export function daysEndingAt(last: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(last, i - count + 1));
}

function checkDay(day: string): void {
  if (!DAY.test(day) || Number.isNaN(Date.parse(`${day}T00:00:00Z`))) {
    throw new RangeError('jour attendu au format YYYY-MM-DD');
  }
}

/**
 * Compteurs quotidiens au-dessus de `StateStore` : seulement des nombres, sous des noms courts
 * (jamais un titre ni un message). Une seule instance, partagée par les modules via `main.ts` :
 * ses `increment` passent l'un après l'autre (lecture puis écriture dans une même file), donc
 * deux modules qui comptent le même jour au même moment ne perdent aucune mise à jour.
 */
export class DailyCounters {
  private readonly state: StateStore;
  private queue: Promise<void> = Promise.resolve();

  public constructor(state: StateStore) {
    this.state = state;
  }

  /** Ajoute `n` (entier ≥ 0) au compteur `key` du jour `day`. */
  public async increment(day: string, key: string, n = 1): Promise<void> {
    await this.incrementAll(day, { [key]: n });
  }

  /**
   * Ajoute plusieurs compteurs du jour `day` en une seule lecture et une seule écriture : tous ou
   * aucun. Une entrée invalide refuse le tout.
   */
  public async incrementAll(day: string, added: Counts): Promise<void> {
    checkDay(day);
    for (const [key, n] of Object.entries(added)) {
      if (key === '') throw new RangeError('nom de compteur vide');
      if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('n doit être un entier ≥ 0');
    }
    const entries = Object.entries(added).filter(([, n]) => n > 0);
    if (entries.length === 0) return;
    await this.enqueue(async () => {
      const counts = { ...(await this.read(day)) };
      for (const [key, n] of entries) counts[key] = (counts[key] ?? 0) + n;
      await this.state.set(dayKey(day), JSON.stringify(counts));
    });
  }

  /**
   * Somme, sur `days`, des compteurs dont le nom commence par `prefix` (`''` = tous). Un jour sans
   * donnée compte zéro.
   */
  public async sum(days: readonly string[], prefix: string): Promise<Record<string, number>> {
    for (const day of days) checkDay(day);
    await this.queue;
    const total: Record<string, number> = {};
    for (const day of days) {
      for (const [key, value] of Object.entries(await this.read(day))) {
        if (key.startsWith(prefix)) total[key] = (total[key] ?? 0) + value;
      }
    }
    return total;
  }

  /** Supprime les jours antérieurs à `oldestKept` ; renvoie le nombre de jours supprimés. */
  public async purgeBefore(oldestKept: string): Promise<number> {
    checkDay(oldestKept);
    let removed = 0;
    await this.enqueue(async () => {
      for (const key of await this.state.keys(DAY_KEY_PREFIX)) {
        const day = key.slice(DAY_KEY_PREFIX.length);
        // Une clé du préfixe qui n'est pas un jour valide est laissée telle quelle.
        if (DAY.test(day) && day < oldestKept) {
          await this.state.delete(key);
          removed++;
        }
      }
    });
    return removed;
  }

  /** Compteurs d'un jour ; une valeur illisible vaut zéro partout (elle sera réécrite). */
  private async read(day: string): Promise<Counts> {
    const raw = await this.state.get(dayKey(day));
    if (raw === undefined) return {};
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
      return Object.fromEntries(
        Object.entries(parsed).filter(
          (entry): entry is [string, number] =>
            typeof entry[1] === 'number' && Number.isSafeInteger(entry[1]) && entry[1] >= 0,
        ),
      );
    } catch {
      return {};
    }
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.queue.then(task);
    // Un échec n'empêche pas les suivants ; l'appelant reçoit son erreur.
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function dayKey(day: string): string {
  return `${DAY_KEY_PREFIX}${day}`;
}
