import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, ScheduledTask, SlashCommand } from '../core/Module.js';
import { formatAgenda, localDate, longDate } from '../format/agenda.js';
import { compactAgenda, formatCounters, formatOpenPrs } from '../format/briefing.js';
import type { CalendarClient } from '../services/CalendarClient.js';
import type { DailyCounters } from '../services/DailyCounters.js';
import type { OwnerMessenger } from '../services/OwnerMessenger.js';
import type { PullRequestClient } from '../services/PullRequestClient.js';

interface BriefingDeps {
  readonly calendar: CalendarClient | undefined;
  readonly github: Pick<PullRequestClient, 'listOpenPullRequests'> | undefined;
  readonly counters: Pick<DailyCounters, 'sum'>;
  readonly sites: boolean;
  readonly contacts: boolean;
  readonly messenger: OwnerMessenger;
  readonly logger: Logger;
  readonly timezone: string;
  readonly cron: string;
  readonly commandsEnabled: boolean;
  readonly now?: () => Date;
}

export class DailyBriefing implements Module {
  public readonly name = 'daily-briefing';
  public readonly tasks: readonly ScheduledTask[];
  public readonly commands: readonly SlashCommand[];

  public constructor(private readonly deps: BriefingDeps) {
    this.tasks = [
      {
        name: 'morning',
        cron: deps.cron,
        run: async () => deps.messenger.send(await this.build()),
      },
    ];
    this.commands = deps.commandsEnabled
      ? [
          {
            data: new SlashCommandBuilder()
              .setName('today')
              .setDescription('Afficher ton briefing du jour')
              .setDefaultMemberPermissions(0),
            execute: async (interaction) => {
              await interaction.deferReply({ flags: MessageFlags.Ephemeral });
              await interaction.editReply({
                content: await this.build(),
                allowedMentions: { parse: [] },
              });
            },
          },
        ]
      : [];
  }

  private async build(): Promise<string> {
    const { calendar, github, timezone: tz, counters, sites, contacts } = this.deps;
    const now = this.deps.now?.() ?? new Date();
    const date = localDate(now, tz);
    const sections: Promise<string>[] = [];
    if (github)
      sections.push(
        this.section('GitHub', async () => formatOpenPrs(await github.listOpenPullRequests())),
      );
    if (sites || contacts)
      sections.push(
        this.section('Compteurs', async () =>
          formatCounters(await counters.sum([date], ''), { sites, contacts }),
        ),
      );
    if (calendar)
      sections.push(
        this.section('Agenda', async () => {
          const events = await calendar.listEventsForDay(date, tz);
          const remaining = events.filter(
            (event) => event.kind === 'all-day' || Date.parse(event.end) > now.getTime(),
          );
          return remaining.length
            ? compactAgenda(formatAgenda(remaining, { date, tz }))
            : '📅 Aucun événement en cours ou à venir aujourd’hui.';
        }),
      );
    return [`☀️ **Briefing du ${longDate(date)}**`, ...(await Promise.all(sections))].join('\n\n');
  }

  private async section(source: string, read: () => Promise<string>): Promise<string> {
    try {
      return await read();
    } catch (error) {
      // Le code seulement : le message d'erreur peut citer un titre de PR ou d'événement.
      this.deps.logger.warn('rubrique du briefing indisponible', {
        source,
        code: errorCode(error) ?? 'erreur',
      });
      return `${source} · données indisponibles`;
    }
  }
}
