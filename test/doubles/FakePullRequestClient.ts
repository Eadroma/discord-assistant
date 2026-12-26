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

  public listPullRequestsClosedBetween(from: Date, to: Date): Promise<ClosedPullRequests> {
    this.calls.push(`closed:${from.toISOString()}..${to.toISOString()}`);
    return this.answer(this.closed);
  }

  private answer<T>(value: T): Promise<T> {
    return this.error ? Promise.reject(this.error) : Promise.resolve(value);
  }
}
