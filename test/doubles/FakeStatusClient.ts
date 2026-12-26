import type { Site, StatusClient } from '../../src/services/StatusClient.js';

/** Renvoie `sites` (ou lève `error`) et compte les appels. */
export class FakeStatusClient implements StatusClient {
  public sites: Site[] = [];
  public error: Error | undefined;
  public calls = 0;

  public listSites(): Promise<Site[]> {
    this.calls++;
    return this.error ? Promise.reject(this.error) : Promise.resolve(this.sites);
  }
}
