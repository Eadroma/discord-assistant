import {
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { errorCode, type Logger } from '../core/Logger.js';
import type { Module, SlashCommand } from '../core/Module.js';
import {
  formatPendingPrs,
  MAX_PENDING_LINES,
  PENDING_PRS_TITLE,
  PENDING_PRS_UNAVAILABLE,
  sortPendingPrs,
  type PendingPr,
} from '../format/pendingPrs.js';
import type { OpenPullRequest, PullRequestClient } from '../services/PullRequestClient.js';

export interface PendingPrsDeps {
  readonly github: PullRequestClient;
  readonly logger: Logger;
  readonly now?: () => Date;
}

/** Statuts lus en même temps au plus (chacun fait 3 appels GitHub). */
const STATUS_CONCURRENCY = 5;

/**
 * `/pr` : les PR ouvertes des dépôts du propriétaire, avec CI, relectures et ancienneté, en
 * réponse éphémère. Le Bot vérifie l'auteur avant d'appeler `execute`.
 */
export class PendingPrs implements Module {
  public readonly name = 'pending-prs';
  public readonly commands: readonly SlashCommand[];
  private readonly github: PullRequestClient;
  private readonly logger: Logger;
  private readonly now: () => Date;

  public constructor(deps: PendingPrsDeps) {
    this.github = deps.github;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.commands = [
      {
        data: new SlashCommandBuilder()
          .setName('pr')
          .setDescription('PR ouvertes sur tes dépôts : CI, relectures, ancienneté')
          // Masquée par défaut à tous les membres du serveur (hors administrateurs).
          .setDefaultMemberPermissions(0),
        execute: (interaction) => this.execute(interaction),
      },
    ];
  }

  public async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    // Avant tout appel à GitHub : une interaction doit recevoir une réponse en 3 s.
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    let description: string;
    try {
      const { pullRequests, truncated } = await this.github.listOpenPullRequests();
      const shown = sortPendingPrs(pullRequests.map((pr) => ({ pr }))).slice(0, MAX_PENDING_LINES);
      const detailed = await this.withStatuses(shown.map(({ pr }) => pr));
      description = formatPendingPrs(detailed, {
        now: this.now(),
        total: pullRequests.length,
        truncated,
      });
      this.logger.info('commande /pr', { open: pullRequests.length, shown: detailed.length });
    } catch (error) {
      this.logger.error('commande /pr : GitHub indisponible', {
        code: errorCode(error) ?? 'erreur',
      });
      description = PENDING_PRS_UNAVAILABLE;
    }

    const embed = new EmbedBuilder().setTitle(PENDING_PRS_TITLE).setDescription(description);
    await interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
  }

  /** Statut de chaque PR ; un statut illisible laisse la ligne sans CI ni relectures. */
  private async withStatuses(prs: readonly OpenPullRequest[]): Promise<PendingPr[]> {
    const result: PendingPr[] = [];
    let failed = 0;
    let code: string | undefined;
    for (let i = 0; i < prs.length; i += STATUS_CONCURRENCY) {
      const batch = prs.slice(i, i + STATUS_CONCURRENCY);
      const statuses = await Promise.all(
        batch.map(async (pr): Promise<PendingPr> => {
          try {
            const status = await this.github.getPullRequestStatus(pr.repo, pr.number);
            return { pr, status };
          } catch (error) {
            failed++;
            code ??= errorCode(error) ?? 'erreur';
            return { pr, status: undefined };
          }
        }),
      );
      result.push(...statuses);
    }
    if (failed > 0) this.logger.warn('commande /pr : statuts illisibles', { failed, code });
    return result;
  }
}
