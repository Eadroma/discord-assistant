import type {
  ClosedPullRequests,
  OpenPullRequests,
  PullRequestClient,
  PullRequestStatus,
} from '../../src/services/PullRequestClient.js';

/** Renvoie les valeurs posées par le test (ou lève `error`) et garde les appels. */
export class FakePullRequestClient implements PullRequestClient {
  public open: OpenPullRequests = { pullRequests: [], truncated: false };
  public closed: ClosedPullRequests = { pullRequests: [], truncated: false };
  /** Statut par `repo#numéro`. */
  public readonly statuses = new Map<string, PullRequestStatus>();
  public error: Error | undefined;
  public readonly calls: string[] = [];

  public listOpenPullRequests(): Promise<OpenPullRequests> {
    this.calls.push('open');
    return this.answer(this.open);
  }

  public getPullRequestStatus(repo: string, number: number): Promise<PullRequestStatus> {
    const key = `${repo}#${String(number)}`;
    this.calls.push(`status:${key}`);
    if (this.error) return Promise.reject(this.error);
    const status = this.statuses.get(key);
    return status === undefined
      ? Promise.reject(new Error(`statut non prévu : ${key}`))
      : Promise.resolve(status);
  }

  /** Rend les PR de `closed` fermées dans `[from, to[`, comme le vrai client. */
  public listPullRequestsClosedBetween(
    from: Date,
    to: Date,
    options?: { readonly details?: boolean },
  ): Promise<ClosedPullRequests> {
    const suffix = options?.details === false ? ':sans-détail' : '';
    this.calls.push(`closed:${from.toISOString()}..${to.toISOString()}${suffix}`);
    return this.answer({
      ...this.closed,
      pullRequests: this.closed.pullRequests.filter(
        (pr) => pr.closedAt >= from && pr.closedAt < to,
      ),
    });
  }

  private answer<T>(value: T): Promise<T> {
    return this.error ? Promise.reject(this.error) : Promise.resolve(value);
  }
}
