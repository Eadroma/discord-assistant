import { checkPrefix, type StateStore } from '../../src/services/StateStore.js';

/** État en mémoire ; `values` est lisible et modifiable par les tests. */
export class InMemoryStateStore implements StateStore {
  public readonly values = new Map<string, string>();
  /** Valeurs écrites, dans l'ordre. */
  public readonly writes: [string, string][] = [];

  public constructor(initial: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(initial)) this.values.set(key, value);
  }

  public get(key: string): Promise<string | undefined> {
    return Promise.resolve(this.values.get(key));
  }

  public set(key: string, value: string): Promise<void> {
    this.values.set(key, value);
    this.writes.push([key, value]);
    return Promise.resolve();
  }

  /** Clés supprimées, dans l'ordre. */
  public readonly deletes: string[] = [];

  public delete(key: string): Promise<void> {
    this.values.delete(key);
    this.deletes.push(key);
    return Promise.resolve();
  }

  public keys(prefix: string): Promise<string[]> {
    try {
      checkPrefix(prefix);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    return Promise.resolve([...this.values.keys()].filter((k) => k.startsWith(prefix)).sort());
  }
}
