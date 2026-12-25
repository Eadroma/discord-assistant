import { describe, expect, it } from 'vitest';
import {
  dayBounds,
  EMPTY_AGENDA,
  formatAgenda,
  localDate,
  nextDate,
} from '../../src/format/agenda.js';
import type { CalendarEvent } from '../../src/services/CalendarClient.js';

const TZ = 'Europe/Paris';
const DAY = { date: '2026-12-25', tz: TZ };

describe('formatAgenda', () => {
  it('journée vide', () => {
    expect(formatAgenda([], DAY)).toBe("Rien à l'agenda aujourd'hui.");
    expect(EMPTY_AGENDA).toBe("Rien à l'agenda aujourd'hui.");
  });

  it("liste d'abord la journée entière, puis les événements horaires avec le lieu", () => {
    const events: CalendarEvent[] = [
      {
        kind: 'timed',
        title: 'Réunion',
        location: 'Salle 2',
        start: '2026-12-25T09:00:00+01:00',
        end: '2026-12-25T10:30:00+01:00',
      },
      { kind: 'all-day', title: 'Congé', startDate: '2026-12-25', endDate: '2026-12-26' },
      {
        kind: 'timed',
        title: 'Appel',
        start: '2026-12-25T13:15:00Z',
        end: '2026-12-25T14:00:00Z',
      },
    ];
    expect(formatAgenda(events, DAY)).toBe(
      [
        '**Agenda du vendredi 25 décembre**',
        '- Journée entière : Congé',
        '- 09:00–10:30 Réunion · Salle 2',
        '- 14:15–15:00 Appel',
      ].join('\n'),
    );
  });

  it("n'affiche pas de lieu quand il n'y en a pas", () => {
    const line = formatAgenda(
      [
        {
          kind: 'timed',
          title: 'Sport',
          start: '2026-12-25T18:00:00+01:00',
          end: '2026-12-25T19:00:00+01:00',
        },
      ],
      DAY,
    ).split('\n')[1];
    expect(line).toBe('- 18:00–19:00 Sport');
  });

  it('marque « (suite) » un événement qui chevauche minuit', () => {
    const text = formatAgenda(
      [
        {
          kind: 'timed',
          title: 'Garde',
          start: '2026-12-24T22:00:00+01:00',
          end: '2026-12-25T02:00:00+01:00',
        },
        { kind: 'all-day', title: 'Vacances', startDate: '2026-12-20', endDate: '2027-01-03' },
      ],
      DAY,
    );
    expect(text.split('\n').slice(1)).toEqual([
      '- Journée entière : Vacances (suite)',
      '- 00:00–02:00 Garde (suite)',
    ]);
  });

  it('échappe la mise en forme Discord du titre et du lieu', () => {
    const text = formatAgenda(
      [
        {
          kind: 'timed',
          title: '**Urgent** @everyone',
          location: '[ici](<x>)',
          start: '2026-12-25T09:00:00+01:00',
          end: '2026-12-25T10:00:00+01:00',
        },
        { kind: 'all-day', title: '~~Congé~~', startDate: '2026-12-25', endDate: '2026-12-26' },
      ],
      DAY,
    );
    expect(text.split('\n').slice(1)).toEqual([
      '- Journée entière : \\~\\~Congé\\~\\~',
      '- 09:00–10:00 \\*\\*Urgent\\*\\* \\@everyone · \\[ici\\]\\(\\<x\\>\\)',
    ]);
  });

  it('montre la fin avec la date quand l’événement finit un autre jour', () => {
    const text = formatAgenda(
      [
        {
          kind: 'timed',
          title: 'Soirée',
          start: '2026-12-25T22:00:00+01:00',
          end: '2026-12-26T02:00:00+01:00',
        },
        {
          kind: 'timed',
          title: 'Garde',
          start: '2026-12-24T20:00:00+01:00',
          end: '2026-12-27T08:00:00+01:00',
        },
        {
          kind: 'timed',
          title: 'Veillée',
          start: '2026-12-25T23:00:00+01:00',
          end: '2026-12-26T00:00:00+01:00',
        },
      ],
      DAY,
    );
    expect(text.split('\n').slice(1)).toEqual([
      '- 22:00 → 26/12 02:00 Soirée',
      '- 00:00 → 27/12 08:00 Garde (suite)',
      '- 23:00–00:00 Veillée',
    ]);
  });

  it('écarte une journée entière dont la date de fin (exclusive) est aujourd’hui', () => {
    const events: CalendarEvent[] = [
      { kind: 'all-day', title: 'Hier', startDate: '2026-12-24', endDate: '2026-12-25' },
    ];
    expect(formatAgenda(events, DAY)).toBe(EMPTY_AGENDA);
  });
});

describe('bornes du jour', () => {
  it('un jour normal dure 24 h, de minuit à minuit à Paris', () => {
    expect(dayBounds('2026-12-25', TZ)).toEqual({
      timeMin: '2026-12-24T23:00:00.000Z',
      timeMax: '2026-12-25T23:00:00.000Z',
    });
  });

  it("le dernier dimanche de mars (passage à l'heure d'été) dure 23 h", () => {
    const { timeMin, timeMax } = dayBounds('2026-03-29', TZ);
    expect(timeMin).toBe('2026-03-28T23:00:00.000Z');
    expect(timeMax).toBe('2026-03-29T22:00:00.000Z');
    expect(Date.parse(timeMax) - Date.parse(timeMin)).toBe(23 * 3600 * 1000);
  });

  it("le dernier dimanche d'octobre dure 25 h", () => {
    const { timeMin, timeMax } = dayBounds('2026-10-25', TZ);
    expect(Date.parse(timeMax) - Date.parse(timeMin)).toBe(25 * 3600 * 1000);
  });

  it('un fuseau qui saute minuit ouvre le jour au changement d’heure', () => {
    // 00:00 → 01:00 : minuit n'existe pas, le jour commence à 01:00 locale.
    expect(dayBounds('2026-09-06', 'America/Santiago').timeMin).toBe('2026-09-06T04:00:00.000Z');
    expect(dayBounds('2026-03-08', 'America/Havana').timeMin).toBe('2026-03-08T05:00:00.000Z');
    // La veille se termine au même instant.
    expect(dayBounds('2026-09-05', 'America/Santiago').timeMax).toBe('2026-09-06T04:00:00.000Z');
  });

  it('un fuseau qui recule à minuit ouvre le jour au second passage à minuit', () => {
    // 2026-04-05 à Santiago : 00:00 (UTC−3) → 23:00 la veille (UTC−4).
    expect(dayBounds('2026-04-05', 'America/Santiago')).toEqual({
      timeMin: '2026-04-05T04:00:00.000Z',
      timeMax: '2026-04-06T04:00:00.000Z',
    });
  });

  it('localDate suit le fuseau, nextDate change de mois et d’année', () => {
    expect(localDate(new Date('2026-12-24T23:30:00Z'), TZ)).toBe('2026-12-25');
    expect(localDate(new Date('2026-12-24T23:30:00Z'), 'UTC')).toBe('2026-12-24');
    expect(nextDate('2026-12-31')).toBe('2027-01-01');
    expect(() => nextDate('25/12/2026')).toThrow(RangeError);
  });
});
