import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode, type Logger } from '../core/Logger.js';

/** Petites valeurs persistantes (des ids), jamais de contenu de message. */
export interface StateStore {
  /** Valeur de `key`, ou `undefined` si elle n'existe pas (ou si le fichier est absent ou illisible). */
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
  /** Supprime `key` ; sans effet si elle n'existe pas. */
  delete(key: string): Promise<void>;
  /**
   * Clés qui commencent par `prefix` (triées). Un préfixe vide est refusé (`RangeError`) : chaque
   * module ne liste que ses propres clés.
   */
  keys(prefix: string): Promise<string[]>;
}

/** Refuse un préfixe vide : lister tout l'état n'est jamais voulu. */
export function checkPrefix(prefix: string): void {
  if (prefix === '') throw new RangeError('keys() demande un préfixe non vide');
}

export interface JsonFileStateStoreDeps {
  /** Dossier du fichier `state.json` (`STATE_DIR`), créé s'il manque. */
  readonly dir: string;
  readonly logger: Logger;
}

export const STATE_FILE = 'state.json';

/**
 * `STATE_DIR/state.json`, un objet plat de chaînes (`{ "lastContactMessageId": "…" }`).
 * Écriture atomique : fichier temporaire (mode 600) puis `rename`. Un fichier corrompu est
 * journalisé en avertissement (sans son contenu) et traité comme vide ; la prochaine écriture le
 * remplace. Les écritures sont faites l'une après l'autre.
 *
 * Si l'écriture est impossible (`STATE_DIR` non inscriptible, disque plein), `set` et `delete` ne
 * rejettent pas : les changements restent en mémoire, `get` et `keys` les voient, et `issue()` donne
 * le code. Chaque écriture suivante réessaie, et réécrit tout ce qui était en attente.
 */
export class JsonFileStateStore implements StateStore {
  private readonly dir: string;
  private readonly file: string;
  private readonly logger: Logger;
  private writes: Promise<void> = Promise.resolve();
  /** Changements pas encore dans le fichier ; `undefined` = clé supprimée. */
  private readonly pending = new Map<string, string | undefined>();
  private issueCode: string | undefined;

  public constructor(deps: JsonFileStateStoreDeps) {
    this.dir = deps.dir;
    this.file = join(deps.dir, STATE_FILE);
    this.logger = deps.logger;
  }

  /** Code de l'erreur qui oblige à garder l'état en mémoire, ou `undefined` si tout est écrit. */
  public issue(): string | undefined {
    return this.issueCode;
  }

  /**
   * Vérifie au démarrage que l'état est lisible et que le dossier accepte un fichier, sans toucher à
   * `state.json`. Ne rejette jamais : le résultat est dans `issue()`.
   */
  public checkWritable(): Promise<void> {
    return this.enqueue(async () => {
      try {
        await this.read();
        await rm(await this.writeTemporary(''), { force: true });
        this.persisted();
      } catch (error) {
        this.keptInMemory(error);
      }
    });
  }

  public async get(key: string): Promise<string | undefined> {
    await this.writes;
    return (await this.current())[key];
  }

  public set(key: string, value: string): Promise<void> {
    return this.update(key, value);
  }

  public delete(key: string): Promise<void> {
    return this.update(key, undefined);
  }

  public async keys(prefix: string): Promise<string[]> {
    checkPrefix(prefix);
    // Même file que les écritures : la liste voit toutes les écritures déjà demandées.
    await this.writes;
    return Object.keys(await this.current())
      .filter((key) => key.startsWith(prefix))
      .sort();
  }

  /**
   * Lecture, modification puis écriture atomique, dans la file des écritures. Le fichier n'est pas
   * réécrit pour supprimer une clé absente. S'il est illisible (droits), il n'est pas remplacé.
   */
  private update(key: string, value: string | undefined): Promise<void> {
    return this.enqueue(async () => {
      try {
        const state = await this.read();
        if (value === undefined && this.pending.size === 0 && !Object.hasOwn(state, key)) return;
        this.pending.set(key, value);
        const text = `${JSON.stringify(this.withPending(state), null, 2)}\n`;
        await this.writeAtomic(text);
        this.pending.clear();
        this.persisted();
      } catch (error) {
        this.pending.set(key, value);
        this.keptInMemory(error);
      }
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this.writes.then(task);
    // Une tâche qui rejette n'empêche pas les suivantes ; l'appelant reçoit son erreur.
    this.writes = run.catch(() => undefined);
    return run;
  }

  /** Fichier et changements en attente. Un fichier illisible compte comme vide si l'état est en mémoire. */
  private async current(): Promise<Record<string, string>> {
    let state: Record<string, string> = {};
    try {
      state = await this.read();
    } catch (error) {
      if (this.issueCode === undefined) throw error;
    }
    return this.withPending(state);
  }

  private withPending(state: Record<string, string>): Record<string, string> {
    const merged = new Map<string, string | undefined>([...Object.entries(state), ...this.pending]);
    return Object.fromEntries(
      [...merged].filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
  }

  /** Journalisé une fois par code, pas à chaque écriture. Jamais le message d'erreur. */
  private keptInMemory(error: unknown): void {
    const code = errorCode(error) ?? 'erreur';
    if (code !== this.issueCode) {
      this.logger.error("état non enregistré, gardé en mémoire (perdu à l'arrêt)", { code });
    }
    this.issueCode = code;
  }

  private persisted(): void {
    if (this.issueCode === undefined || this.pending.size > 0) return;
    this.issueCode = undefined;
    this.logger.info('état de nouveau enregistré');
  }

  private async read(): Promise<Record<string, string>> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (error) {
      if (isNotFound(error)) return {};
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (isStringRecord(parsed)) return { ...parsed };
    } catch {
      // Traité ci-dessous, comme un objet invalide.
    }
    this.logger.warn("fichier d'état illisible, ignoré", { file: this.file });
    return {};
  }

  private async writeAtomic(text: string): Promise<void> {
    const tmp = await this.writeTemporary(text);
    try {
      await rename(tmp, this.file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  /** Écrit `text` dans un nouveau fichier temporaire de `dir` et renvoie son chemin. */
  private async writeTemporary(text: string): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      const handle = await open(tmp, 'wx', 0o600);
      try {
        // open() applique l'umask, qui ne peut que retirer des droits (0o600 & ~umask) : chmod
        // garantit exactement 600, lecture et écriture par le seul propriétaire.
        await handle.chmod(0o600);
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
    return tmp;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.values(value).every((v) => typeof v === 'string')
  );
}
