import type { OthersActivity, RepoActivityClient } from '../../src/services/RepoActivityClient.js';

/** Renvoie `activity` (ou lève `error`) et garde les dates demandées. */
export class FakeRepoActivityClient implements RepoActivityClient {
  public activity: OthersActivity = { issues: [], stars: [], forks: [] };
  public error: Error | undefined;
  public readonly calls: Date[] = [];

  public listOthersActivitySince(since: Date): Promise<OthersActivity> {
    this.calls.push(since);
    return this.error ? Promise.reject(this.error) : Promise.resolve(this.activity);
  }
}
