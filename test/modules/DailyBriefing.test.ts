import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { expect, it, vi } from 'vitest';
import { DailyBriefing } from '../../src/modules/DailyBriefing.js';
import { FakeMessenger } from '../doubles/FakeMessenger.js';
import { FakeCalendarClient } from '../doubles/FakeCalendarClient.js';
import { FakeLogger } from '../doubles/FakeLogger.js';
import { FakePullRequestClient } from '../doubles/FakePullRequestClient.js';

function setup(commandsEnabled = true) {
  const logger = new FakeLogger();
  const calendar = new FakeCalendarClient();
  const github = new FakePullRequestClient();
  const messenger = new FakeMessenger();
  const sum = vi.fn().mockResolvedValue({ 'siteChecks:a': 3, 'siteUp:a': 2, contacts: 4 });
  const briefing = new DailyBriefing({
    calendar,
    github,
    messenger,
    counters: { sum },
    contacts: true,
    sites: true,
    commandsEnabled,
    logger,
    timezone: 'Europe/Paris',
    cron: '0 9 * * *',
    now: () => new Date('2026-03-28T23:30:00Z'),
  });
  return { calendar, github, messenger, sum, briefing, logger };
}

it('envoie le DM sans serveur et utilise le même jour local pour chaque source', async () => {
  const { calendar, messenger, sum, briefing } = setup(false);
  expect(briefing.commands).toEqual([]);
  calendar.events = ['00:30', '01:00'].map((end) => ({
    kind: 'timed',
    start: '2026-03-29T00:00:00+01:00',
    end: `2026-03-29T${end}:00+01:00`,
    title: 'Fin ' + end,
  }));
  await briefing.tasks[0]?.run();
  expect(calendar.calls).toEqual([{ date: '2026-03-29', tz: 'Europe/Paris' }]);
  expect(sum).toHaveBeenCalledWith(['2026-03-29'], '');
  expect(messenger.sent).toHaveLength(1);
  const [text] = messenger.sent;
  expect(text).toContain('Fin 01:00');
  expect(text).not.toContain('Fin 00:30');
  expect(text).toContain('2/3');
  expect(text).toContain('📬 **Contacts** · Reçus depuis minuit : 4');
  expect(text).toContain('📅 **Agenda**\n- 00:00–01:00 Fin 01:00');
  expect(text).not.toContain('Agenda du');
});

it('répond en éphémère malgré une panne et ne divulgue pas son détail', async () => {
  const { github, messenger, briefing, logger } = setup();
  github.error = new Error('détail confidentiel');
  const deferReply = vi.fn(),
    editReply = vi.fn<(reply: { content: string; allowedMentions: unknown }) => void>();
  const [command] = briefing.commands;
  expect(command?.data.name).toBe('today');
  await command?.execute({ deferReply, editReply } as unknown as ChatInputCommandInteraction);
  expect(deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
  const reply = editReply.mock.calls[0]?.[0];
  expect(reply?.allowedMentions).toEqual({ parse: [] });
  expect(reply?.content).toContain('🐙 **GitHub** · Données indisponibles');
  expect(reply?.content).not.toContain('confidentiel');
  expect(reply?.content).toContain('2/3');
  expect(messenger.sent).toEqual([]);
  expect(logger.byLevel('warn')[0]?.context).toEqual({ source: 'GitHub', code: 'erreur' });
  expect(JSON.stringify(logger.entries)).not.toContain('confidentiel');
});

it('garde les compteurs et signale les résultats partiels dans un seul message', async () => {
  const { github, calendar, briefing, messenger } = setup();
  github.open = { pullRequests: [], truncated: true };
  calendar.events = Array.from({ length: 100 }, () => ({
    kind: 'all-day',
    title: 'Un événement assez long',
    startDate: '2026-03-29',
    endDate: '2026-03-30',
  }));
  await briefing.tasks[0]?.run();
  expect(messenger.sent[0]).toContain('Agenda abrégé');
  expect(messenger.sent[0]).toContain('Résultats partiels');
  expect(messenger.sent[0]?.length).toBeLessThanOrEqual(2000);
});

it('garde l’en-tête de chaque rubrique quand une source est indisponible', async () => {
  const { sum, calendar, briefing, messenger } = setup();
  sum.mockRejectedValue(new Error('lecture impossible'));
  calendar.events = [];
  await briefing.tasks[0]?.run();
  const [text] = messenger.sent;
  expect(text).toContain(
    '🌐 **Sites** · Données indisponibles\n📬 **Contacts** · Données indisponibles',
  );
  expect(text).toContain('📅 **Agenda** · Aucun événement en cours ou à venir');
  expect(text).not.toContain('Compteurs');
});

it('affiche l’agenda vide quand aucun événement gardé ne tombe dans la journée', async () => {
  const { calendar, briefing, messenger } = setup();
  calendar.events = [
    { kind: 'all-day', title: 'Hier', startDate: '2026-03-28', endDate: '2026-03-29' },
  ];
  await briefing.tasks[0]?.run();
  const [text] = messenger.sent;
  expect(text).toContain('📅 **Agenda** · Aucun événement en cours ou à venir');
  expect(text).not.toContain('Hier');
});
