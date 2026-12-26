import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Logger } from '../core/Logger.js';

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
 */
export class JsonFileStateStore implements StateStore {
  private readonly dir: string;
  private readonly file: string;
  private readonly logger: Logger;
  private writes: Promise<void> = Promise.resolve();

  public constructor(deps: JsonFileStateStoreDeps) {
    this.dir = deps.dir;
    this.file = join(deps.dir, STATE_FILE);
    this.logger = deps.logger;
  }

  public async get(key: string): Promise<string | undefined> {
    await this.writes;
    return (await this.read())[key];
  }

  public set(key: string, value: string): Promise<void> {
    return this.update((state) => {
      state[key] = value;
      return true;
    });
  }

  public delete(key: string): Promise<void> {
    return this.update((state) => {
      if (!Object.hasOwn(state, key)) return false;
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete -- clé d'un objet plat lu du fichier
      delete state[key];
      return true;
    });
  }

  public async keys(prefix: string): Promise<string[]> {
    checkPrefix(prefix);
    // Même file que les écritures : la liste voit toutes les écritures déjà demandées.
    await this.writes;
    return Object.keys(await this.read())
      .filter((key) => key.startsWith(prefix))
      .sort();
  }

  /**
   * Lecture, modification puis écriture atomique, dans la file des écritures. `change` renvoie
   * `false` s'il n'a rien modifié : le fichier n'est alors pas réécrit.
   */
  private update(change: (state: Record<string, string>) => boolean): Promise<void> {
    const write = this.writes.then(async () => {
      const state = await this.read();
      if (!change(state)) return;
      await this.writeAtomic(`${JSON.stringify(state, null, 2)}\n`);
    });
    // Une écriture ratée n'empêche pas les suivantes ; l'appelant reçoit son erreur.
    this.writes = write.catch(() => undefined);
    return write;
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
      await rename(tmp, this.file);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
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
