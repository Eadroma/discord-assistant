import type { CalendarEvent } from '../services/CalendarClient.js';
import { escapeMarkdown } from './markdown.js';

export const EMPTY_AGENDA = "Rien à l'agenda aujourd'hui.";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Date du jour (`YYYY-MM-DD`) de l'instant `now` dans le fuseau `tz`. */
export function localDate(now: Date, tz: string): string {
  const parts = partsIn(now, tz);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

/** Lendemain d'une date `YYYY-MM-DD` (calendrier, sans fuseau). */
export function nextDate(date: string): string {
  const [y, m, d] = parseDate(date);
  return new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
}

/**
 * Bornes du jour `date` dans le fuseau `tz` : minuit local et minuit local du lendemain, en ISO UTC.
 * Calculées avec le fuseau, jamais avec +24 h : un jour de changement d'heure dure 23 ou 25 h.
 */
export function dayBounds(date: string, tz: string): { timeMin: string; timeMax: string } {
  return {
    timeMin: new Date(localMidnight(date, tz)).toISOString(),
    timeMax: new Date(localMidnight(nextDate(date), tz)).toISOString(),
  };
}

/**
 * Message du récap : d'abord les événements « journée entière », puis `HH:MM–HH:MM Titre`, et le
 * lieu s'il existe (titre et lieu échappés). Un événement commencé avant le jour porte « (suite) » ;
 * un événement qui finit après minuit montre sa fin avec la date : `22:00 → 26/12 02:00 Titre`.
 * Fonction pure.
 */
export function formatAgenda(
  events: readonly CalendarEvent[],
  day: { readonly date: string; readonly tz: string },
): string {
  const dayStart = localMidnight(day.date, day.tz);
  const dayEnd = localMidnight(nextDate(day.date), day.tz);
  const lines: string[] = [];

  for (const event of events) {
    // Fin exclusive : un événement qui finit le jour même n'en fait pas partie.
    if (event.kind !== 'all-day' || !(event.startDate <= day.date && day.date < event.endDate)) {
      continue;
    }
    const suite = event.startDate < day.date ? ' (suite)' : '';
    lines.push(
      `- Journée entière : ${escapeMarkdown(event.title)}${suite}${place(event.location)}`,
    );
  }

  for (const event of events) {
    if (event.kind !== 'timed') continue;
    const start = Date.parse(event.start);
    const end = Date.parse(event.end);
    if (Number.isNaN(start) || Number.isNaN(end) || end <= dayStart || start >= dayEnd) continue;
    const continued = start < dayStart;
    const from = continued ? '00:00' : clock(start, day.tz);
    const suite = continued ? ' (suite)' : '';
    // Fin à minuit pile : elle reste dans le jour (`23:00–00:00`).
    const span =
      end > dayEnd
        ? `${from} → ${shortDate(end, day.tz)} ${clock(end, day.tz)}`
        : `${from}–${clock(end, day.tz)}`;
    lines.push(`- ${span} ${escapeMarkdown(event.title)}${suite}${place(event.location)}`);
  }

  if (lines.length === 0) return EMPTY_AGENDA;
  return [`**Agenda du ${longDate(day.date)}**`, ...lines].join('\n');
}

function place(location: string | undefined): string {
  return location === undefined ? '' : ` · ${escapeMarkdown(location)}`;
}

/** `HH:MM` de l'instant dans le fuseau. */
export function clock(instant: number, tz: string): string {
  const parts = partsIn(new Date(instant), tz);
  return `${parts.hour}:${parts.minute}`;
}

/** `JJ/MM` de l'instant dans le fuseau. */
function shortDate(instant: number, tz: string): string {
  const parts = partsIn(new Date(instant), tz);
  return `${parts.day}/${parts.month}`;
}

export function longDate(date: string): string {
  const [y, m, d] = parseDate(date);
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

function parseDate(date: string): [number, number, number] {
  const match = DATE.exec(date);
  if (match === null) throw new RangeError('date attendue au format YYYY-MM-DD');
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

type Parts = Record<'year' | 'month' | 'day' | 'hour' | 'minute' | 'second', string>;

const FIELDS: Parts = { year: '', month: '', day: '', hour: '00', minute: '00', second: '00' };

function partsIn(instant: Date, tz: string): Parts {
  const parts: Partial<Parts> = {};
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  for (const { type, value } of format.formatToParts(instant)) {
    if (type in FIELDS) parts[type as keyof Parts] = value;
  }
  return { ...FIELDS, ...parts };
}

/** Décalage du fuseau à cet instant, en ms (heure locale − UTC). */
function offsetAt(instant: number, tz: string): number {
  const p = partsIn(new Date(instant), tz);
  const asUtc = Date.UTC(
    Number(p.year),
    Number(p.month) - 1,
    Number(p.day),
    Number(p.hour),
    Number(p.minute),
    Number(p.second),
  );
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * Premier instant (ms) du jour `date` dans le fuseau `tz` : minuit local, ou l'heure du changement
 * quand le fuseau saute minuit (America/Santiago, America/Havana : 00:00 → 01:00).
 */
function localMidnight(date: string, tz: string): number {
  const [y, m, d] = parseDate(date);
  const guess = Date.UTC(y, m - 1, d);
  const first = guess - offsetAt(guess, tz);
  // Le décalage peut changer entre l'estimation et minuit local : on recalcule une fois. Si minuit
  // n'existe pas ce jour-là, le second calcul tombe la veille et c'est `first` (le changement) qui
  // ouvre le jour : on garde le plus petit candidat dont la date locale est bien `date`.
  const candidates = [guess - offsetAt(first, tz), first].filter(
    (instant) => localDate(new Date(instant), tz) === date,
  );
  return candidates.length === 0 ? first : Math.min(...candidates);
}
