import type {
  DependabotAlert,
  DependabotClient,
  DependabotScan,
} from '../../src/services/DependabotClient.js';

/** Renvoie `alerts` et les compteurs donnés (ou lève `error`), et compte les appels. */
export class FakeDependabotClient implements DependabotClient {
  public alerts: DependabotAlert[] = [];
  public repos = 3;
  public forbidden = 0;
  public truncated = 0;
  public error: Error | undefined;
  public calls = 0;

  public listOpenAlerts(): Promise<DependabotScan> {
    this.calls++;
    if (this.error) return Promise.reject(this.error);
    return Promise.resolve({
      alerts: [...this.alerts],
      repos: this.repos,
      forbidden: this.forbidden,
      truncated: this.truncated,
    });
  }
}

/** Alerte factice : dépôt et paquet inventés. */
export function fakeAlert(fields: Partial<DependabotAlert> & { number: number }): DependabotAlert {
  return {
    repo: 'octo/demo',
    package: 'paquet-factice',
    severity: 'medium',
    summary: 'Faille factice',
    url: `https://github.com/octo/demo/security/dependabot/${String(fields.number)}`,
    ...fields,
  };
}
