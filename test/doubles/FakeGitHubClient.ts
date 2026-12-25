import type { GitHubClient, GitHubEvent } from '../../src/services/GitHubClient.js';

/** Renvoie `events` (ou lève `error`) et garde les dates demandées. */
export class FakeGitHubClient implements GitHubClient {
  public events: GitHubEvent[] = [];
  public error: Error | undefined;
  public readonly calls: Date[] = [];

  public listEventsSince(since: Date): Promise<GitHubEvent[]> {
    this.calls.push(since);
    return this.error ? Promise.reject(this.error) : Promise.resolve(this.events);
  }
}
