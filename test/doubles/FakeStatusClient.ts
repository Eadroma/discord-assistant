import type { Site, SiteList, StatusClient } from '../../src/services/StatusClient.js';

/** Renvoie `sites` (ou lève `error`) et compte les appels ; `truncated` est renvoyé tel quel. */
export class FakeStatusClient implements StatusClient {
  public sites: Site[] = [];
  public truncated = false;
  public error: Error | undefined;
  public calls = 0;

  public listSites(): Promise<SiteList> {
    this.calls++;
    if (this.error) return Promise.reject(this.error);
    return Promise.resolve({ sites: this.sites, truncated: this.truncated });
  }
}
