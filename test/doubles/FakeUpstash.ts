import type { FetchLike } from '../../src/services/UptimeStore.js';

/** Requête reçue, telle quelle (pour vérifier l'URL, les en-têtes et le corps). */
export interface UpstashRequest {
  readonly url: string;
  readonly init: RequestInit;
  /** Corps envoyé (JSON des commandes). */
  readonly body: string;
  readonly commands: string[][];
}

/**
 * Upstash simulé, en mémoire : `POST <url>/pipeline` avec HINCRBY, EXPIRE, LPUSH et LTRIM, comme
 * l'API REST (une entrée `{ result }` par commande). `status` force une réponse HTTP d'erreur ;
 * `failing` fait échouer `fetch` lui-même ; `commandError` répond `{ error }` à une commande.
 */
export class FakeUpstash {
  public readonly hashes = new Map<string, Map<string, number>>();
  public readonly lists = new Map<string, string[]>();
  public readonly ttls = new Map<string, number>();
  public readonly requests: UpstashRequest[] = [];
  public status = 200;
  public failing: 'timeout' | 'network' | undefined;
  public commandError: string | undefined;

  public readonly fetch: FetchLike = (url, init) => {
    const body = typeof init.body === 'string' ? init.body : '';
    const commands = JSON.parse(body) as string[][];
    this.requests.push({ url, init, body, commands });
    if (this.failing === 'timeout') {
      return Promise.reject(new DOMException('délai dépassé', 'TimeoutError'));
    }
    if (this.failing === 'network') return Promise.reject(new TypeError('fetch failed'));
    if (this.status !== 200) {
      return Promise.resolve(new Response('{"error":"détail interne"}', { status: this.status }));
    }
    const answers = commands.map((command) => this.run(command));
    return Promise.resolve(new Response(JSON.stringify(answers), { status: 200 }));
  };

  /** Champs d'un hash, en nombres (`{}` s'il n'existe pas). */
  public hash(key: string): Record<string, number> {
    return Object.fromEntries(this.hashes.get(key) ?? new Map<string, number>());
  }

  private run(command: string[]): { result: unknown } | { error: string } {
    const [name = '', key = '', ...args] = command;
    if (this.commandError === name) return { error: 'ERR simulée' };
    switch (name) {
      case 'HINCRBY': {
        const hash = this.hashes.get(key) ?? new Map<string, number>();
        const field = args[0] ?? '';
        const value = (hash.get(field) ?? 0) + Number(args[1]);
        hash.set(field, value);
        this.hashes.set(key, hash);
        return { result: value };
      }
      case 'EXPIRE':
        this.ttls.set(key, Number(args[0]));
        return { result: 1 };
      case 'LPUSH': {
        const list = this.lists.get(key) ?? [];
        list.unshift(...args.slice().reverse());
        this.lists.set(key, list);
        return { result: list.length };
      }
      case 'LTRIM': {
        const list = this.lists.get(key) ?? [];
        this.lists.set(key, list.slice(Number(args[0]), Number(args[1]) + 1));
        return { result: 'OK' };
      }
      default:
        return { error: `ERR commande inconnue ${name}` };
    }
  }
}
