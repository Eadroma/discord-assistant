import type {
  BranchDeletedEvent,
  CreateEvent,
  GitHubEvent,
  IssueEvent,
  PullRequestEvent,
  PushEvent,
} from '../services/GitHubClient.js';
import type {
  OthersActivity,
  OthersIssue,
  OthersRepoEvent,
} from '../services/RepoActivityClient.js';
import { escapeMarkdown } from './markdown.js';

export const NO_GITHUB_ACTIVITY = 'Aucune activité GitHub sur les dernières 24 h.';
const TITLE = '**Récap GitHub des dernières 24 h**';
const MESSAGES_SHOWN = 3;
const MAX_TEXT = 120;
/** Lignes affichées par catégorie de « Sur tes dépôts », puis « et N autres ». */
export const MAX_OTHERS_LINES = 10;
const OTHERS_TITLE = '**Sur tes dépôts**';

/** DM court quand l'API GitHub ne répond pas : seulement le code (HTTP, `timeout`…). */
export function formatGitHubUnavailable(code: string): string {
  return `Récap GitHub indisponible (${code})`;
}

/**
 * Récap groupé par dépôt (ordre alphabétique) : commits, PR, issues, créations. Puis, s'il y a au
 * moins une ligne, la section « Sur tes dépôts » (activité des autres comptes).
 * `events` va du plus récent au plus ancien. Peut dépasser 2000 caractères : l'OwnerMessenger découpe.
 */
export function formatGitHubRecap(events: readonly GitHubEvent[], others?: OthersActivity): string {
  const othersSection = others === undefined ? undefined : formatOthers(others);
  if (events.length === 0 && othersSection === undefined) return NO_GITHUB_ACTIVITY;

  const byRepo = new Map<string, GitHubEvent[]>();
  for (const event of events) {
    const list = byRepo.get(event.repo) ?? [];
    list.push(event);
    byRepo.set(event.repo, list);
  }

  const sections = [...byRepo.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((repo) => {
      const list = byRepo.get(repo) ?? [];
      const lines = [
        ...pushLines(list.filter((e): e is PushEvent => e.kind === 'push')),
        ...list
          .filter((e): e is PullRequestEvent => e.kind === 'pull_request')
          .reverse()
          .map(pullRequestLine),
        ...list
          .filter((e): e is IssueEvent => e.kind === 'issue')
          .reverse()
          .map(issueLine),
        ...list
          .filter((e): e is CreateEvent => e.kind === 'create')
          .reverse()
          .map(createLine),
        ...deletedBranchLines(
          list.filter((e): e is BranchDeletedEvent => e.kind === 'branch_deleted'),
        ),
      ];
      return [`**${escapeMarkdown(repo)}**`, ...lines].join('\n');
    });

  return [TITLE, ...sections, ...(othersSection === undefined ? [] : [othersSection])].join('\n\n');
}

/** Section « Sur tes dépôts », ou `undefined` si elle n'a aucune ligne. */
function formatOthers(others: OthersActivity): string | undefined {
  const lines = [
    ...capped(others.issues.map(othersIssueLine)),
    ...capped(others.stars.map((star) => othersRepoLine('Étoile', star))),
    ...capped(others.forks.map((fork) => othersRepoLine('Fork', fork))),
  ];
  return lines.length === 0 ? undefined : [OTHERS_TITLE, ...lines].join('\n');
}

function othersIssueLine(issue: OthersIssue): string {
  const kind = issue.kind === 'issue' ? 'Issue' : 'PR';
  return (
    `- ${kind} de ${escapeMarkdown(issue.author)} sur ${escapeMarkdown(issue.repo)} : ` +
    link(issue.number, issue.title, issue.url)
  );
}

function othersRepoLine(kind: 'Étoile' | 'Fork', event: OthersRepoEvent): string {
  return `- ${kind} de ${escapeMarkdown(event.user)} sur ${escapeMarkdown(event.repo)}`;
}

/** Au plus `MAX_OTHERS_LINES` lignes, puis « et N autres ». */
function capped(lines: readonly string[]): string[] {
  if (lines.length <= MAX_OTHERS_LINES) return [...lines];
  const rest = lines.length - MAX_OTHERS_LINES;
  return [...lines.slice(0, MAX_OTHERS_LINES), `- et ${plural(rest, 'autre', 'autres')}`];
}

function pushLines(pushes: readonly PushEvent[]): string[] {
  if (pushes.length === 0) return [];
  const detailed = pushes.filter((p) => p.commits !== undefined);
  const commits = detailed.reduce((sum, p) => sum + (p.commits?.count ?? 0), 0);
  const undetailed = pushes.length - detailed.length;

  const parts: string[] = [];
  if (detailed.length > 0) parts.push(plural(commits, 'commit', 'commits'));
  if (undetailed > 0) {
    const branches = [
      ...new Set(pushes.filter((p) => p.commits === undefined).map((p) => p.branch)),
    ];
    const where = branches.map(escapeMarkdown).join(', ');
    parts.push(`${plural(undetailed, 'push sans détail', 'pushs sans détail')} (${where})`);
  }

  const messages = detailed.flatMap((p) => p.commits?.messages ?? []).slice(0, MESSAGES_SHOWN);
  return [`- ${parts.join(', ')}`, ...messages.map((m) => `  - ${escapeMarkdown(truncate(m))}`)];
}

const PR_ACTION = { opened: 'PR ouverte', closed: 'PR fermée', merged: 'PR fusionnée' } as const;
const ISSUE_ACTION = { opened: 'Issue ouverte', closed: 'Issue fermée' } as const;

function pullRequestLine(pr: PullRequestEvent): string {
  return `- ${PR_ACTION[pr.action]} : ${link(pr.number, pr.title, pr.url)}`;
}

function issueLine(issue: IssueEvent): string {
  return `- ${ISSUE_ACTION[issue.action]} : ${link(issue.number, issue.title, issue.url)}`;
}

function createLine(event: CreateEvent): string {
  if (event.refType === 'repository') return '- Nouveau dépôt';
  return event.ref === undefined
    ? '- Nouvelle branche'
    : `- Nouvelle branche : ${escapeMarkdown(event.ref)}`;
}

function deletedBranchLines(events: readonly BranchDeletedEvent[]): string[] {
  const branches = [...new Set(events.map((e) => e.branch))];
  return branches.map((branch) => `- Branche supprimée : ${escapeMarkdown(branch)}`);
}

/** Lien masqué ; les chevrons empêchent l'aperçu (embed) de Discord. */
function link(number: number, title: string | undefined, url: string): string {
  const text = title === undefined ? `#${String(number)}` : `#${String(number)} ${title}`;
  // `://` coupé par une espace sans chasse : un titre ne crée pas de lien dans le texte du lien.
  return `[${escapeMarkdown(truncate(text)).replace(/:\/\//g, ':\u200b//')}](<${url}>)`;
}

function plural(count: number, one: string, other: string): string {
  return `${String(count)} ${count > 1 ? other : one}`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Coupe à `MAX_TEXT` graphèmes : un emoji n'est jamais coupé en deux. */
function truncate(text: string): string {
  const parts = Array.from(graphemes.segment(text), (s) => s.segment);
  return parts.length > MAX_TEXT ? `${parts.slice(0, MAX_TEXT - 1).join('')}…` : text;
}
