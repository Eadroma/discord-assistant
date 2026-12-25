import type { CalendarClient, CalendarEvent } from '../../src/services/CalendarClient.js';

/** Renvoie les événements fournis (ou lève `error`) et garde les appels. */
export class FakeCalendarClient implements CalendarClient {
  public readonly calls: { date: string; tz: string }[] = [];
  public events: CalendarEvent[] = [];
  public error: unknown;

  public listEventsForDay(date: string, tz: string): Promise<CalendarEvent[]> {
    this.calls.push({ date, tz });
    if (this.error !== undefined) return Promise.reject(this.error as Error);
    return Promise.resolve([...this.events]);
  }
}
