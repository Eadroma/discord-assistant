import type { StateStore } from '../../src/services/StateStore.js';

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
}
