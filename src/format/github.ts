import type {
  BranchDeletedEvent,
  CreateEvent,
  GitHubEvent,
  IssueEvent,
  PullRequestEvent,
  PushEvent,
} from '../services/GitHubClient.js';
import type { EmbedField, OwnerEmbed } from '../services/OwnerMessenger.js';
import type { ClosedPullRequest } from '../services/PullRequestClient.js';
import type { OthersActivity, OthersIssue } from '../services/RepoActivityClient.js';
import { extractChangelog, isNoVisibleChange } from './changelog.js';
import { escapeMarkdown } from './markdown.js';

export const NO_GITHUB_ACTIVITY = 'Aucune activité GitHub sur les dernières 24 h.';
const TITLE = 'Récap GitHub des dernières 24 h';
const MESSAGES_SHOWN = 3;
/** Titres de PR et d'issues (ils portent le lien). */
const MAX_TEXT = 120;
/** Messages de commit : courts pour rester sur une ligne ou deux à 360 px. */
const MAX_COMMIT_TEXT = 72;
/** Phrase « ## Changelog » d'une PR : la limite du contrôle CI, en caractères. */
const MAX_CHANGELOG = 300;
/** Couleur de l'embed : le bleu de Discord, celui du bot. */
export const RECAP_COLOR = 0x5865f2;
/** Limites Discord d'un embed (longueurs en unités UTF-16, comme Discord les compte). */
export const EMBED_LIMITS = { fields: 25, fieldName: 256, fieldValue: 1024, total: 6000 } as const;
const WATCH = 'À regarder';
const STARS_FORKS = 'Étoiles et forks';
const OTHER_REPOS = 'Autres dépôts';

/** Récap prêt à envoyer : une ligne de résumé (aperçu de la notification) et un embed. */
export interface RecapMessage {
  readonly content: string;
  readonly embed: OwnerEmbed;
}

/** PR fusionnée du jour ; `title` et `body` sont des textes de tiers. */
export type MergedPullRequest = Pick<
  ClosedPullRequest,
  'repo' | 'number' | 'title' | 'url' | 'body'
>;

/** DM court quand l'API GitHub ne répond pas : seulement le code (HTTP, `timeout`…). */
export function formatGitHubUnavailable(code: string): string {
  return `Récap GitHub indisponible (${code})`;
}

/**
 * Récap du soir (format A) : `À regarder` (PR et issues des autres), puis un champ par dépôt
 * (ordre alphabétique), puis `Étoiles et forks` regroupés par dépôt. `undefined` si la journée
 * est vide : l'appelant envoie alors {@link NO_GITHUB_ACTIVITY} en texte simple.
 * `events` va du plus récent au plus ancien. Les limites Discord sont tenues par construction.
 *
 * `merged` (PR fusionnées du jour, de la plus ancienne à la plus récente) ajoute en tête de chaque
 * dépôt la phrase « ## Changelog » de ses PR et remplace leurs lignes d'événement ; les titres de
 * commit disparaissent d'un dépôt qui a au moins une phrase. La ligne de résumé ne compte que
 * `events`.
 */
export function formatGitHubRecapEmbed(
  events: readonly GitHubEvent[],
  others?: OthersActivity,
  merged: readonly MergedPullRequest[] = [],
): RecapMessage | undefined {
  const issues = others?.issues ?? [];
  const starsForks = starsAndForks(others);
  const changelogs = changelogsByRepo(merged);
  const visible = [...changelogs].filter(([, c]) => c.lines.length > 0).map(([repo]) => repo);
  if (
    events.length === 0 &&
    issues.length === 0 &&
    starsForks.length === 0 &&
    visible.length === 0
  ) {
    return undefined;
  }

  const byRepo = new Map<string, GitHubEvent[]>();
  for (const event of events) byRepo.set(event.repo, [...(byRepo.get(event.repo) ?? []), event]);
  const repoFields = [...new Set([...byRepo.keys(), ...visible])]
    .sort((a, b) => a.localeCompare(b))
    .map((repo) => ({ repo, lines: repoLines(byRepo.get(repo) ?? [], changelogs.get(repo)) }))
    // Dépôt dont la seule activité est une PR sans changement visible : Discord refuse un champ vide.
    .filter(({ lines }) => lines.length > 0)
    .map(({ repo, lines }) => field(escapeMarkdown(repo), lines));

  const head = issues.length > 0 ? [field(WATCH, issues.map(othersIssueLine))] : [];
  const tail = starsForks.length > 0 ? [field(STARS_FORKS, starsForks)] : [];
  return {
    content: summary(events, byRepo.size || visible.length, issues.length, others),
    embed: { title: TITLE, color: RECAP_COLOR, fields: fitFields(head, repoFields, tail) },
  };
}

/**
 * Garde `head` et `tail`, et autant de dépôts que possible : au plus 25 champs et 6000 caractères.
 * Les dépôts qui ne tiennent pas sont résumés dans un champ `Autres dépôts`.
 */
function fitFields(
  head: readonly EmbedField[],
  repos: readonly EmbedField[],
  tail: readonly EmbedField[],
): EmbedField[] {
  for (let shown = repos.length; shown >= 0; shown--) {
    const hidden = repos.length - shown;
    const more =
      hidden > 0 ? [field(OTHER_REPOS, [`${plural(hidden, 'dépôt', 'dépôts')} de plus`])] : [];
    const fields = [...head, ...repos.slice(0, shown), ...more, ...tail];
    if (fields.length <= EMBED_LIMITS.fields && embedLength(fields) <= EMBED_LIMITS.total) {
      return fields;
    }
  }
  return [...head, ...tail];
}

function embedLength(fields: readonly EmbedField[]): number {
  return fields.reduce((sum, f) => sum + f.name.length + f.value.length, TITLE.length);
}

/** Un champ : nom coupé à 256, lignes gardées tant qu'elles tiennent dans 1024, puis « … et N autres ». */
function field(name: string, lines: readonly string[]): EmbedField {
  const shortName =
    name.length > EMBED_LIMITS.fieldName
      ? `${name.slice(0, EMBED_LIMITS.fieldName - 1).replace(/\\$/, '')}…`
      : name;
  return { name: shortName, value: fitLines(lines, EMBED_LIMITS.fieldValue) };
}

/** Lignes entières seulement : un lien n'est jamais coupé. */
function fitLines(lines: readonly string[], max: number): string {
  for (let kept = lines.length; kept >= 0; kept--) {
    const rest = lines.length - kept;
    const value = [
      ...lines.slice(0, kept),
      ...(rest > 0 ? [`… et ${plural(rest, 'autre', 'autres')}`] : []),
    ].join('\n');
    if (value.length <= max) return value;
  }
  return '…';
}

/** Ligne de résumé : « Récap GitHub : 12 commits, 2 PR fusionnées sur 3 dépôts · 2 à regarder ». */
function summary(
  events: readonly GitHubEvent[],
  repos: number,
  watch: number,
  others: OthersActivity | undefined,
): string {
  const commits = events.reduce(
    (sum, e) => sum + (e.kind === 'push' ? (e.commits?.count ?? 0) : 0),
    0,
  );
  const merged = events.filter((e) => e.kind === 'pull_request' && e.action === 'merged').length;
  const counts = [
    ...(commits > 0 ? [plural(commits, 'commit', 'commits')] : []),
    ...(merged > 0 ? [plural(merged, 'PR fusionnée', 'PR fusionnées')] : []),
  ];
  const where = plural(repos, 'dépôt', 'dépôts');
  const parts = [
    ...(repos === 0
      ? []
      : [counts.length > 0 ? `${counts.join(', ')} sur ${where}` : `activité sur ${where}`]),
    ...(watch > 0 ? [`${String(watch)} à regarder`] : []),
    ...((others?.stars.length ?? 0) > 0
      ? [plural(others?.stars.length ?? 0, 'étoile', 'étoiles')]
      : []),
    ...((others?.forks.length ?? 0) > 0
      ? [plural(others?.forks.length ?? 0, 'fork', 'forks')]
      : []),
  ];
  return `Récap GitHub : ${parts.join(' · ')}`;
}

/** PR fusionnées du jour d'un dépôt, prêtes à afficher. */
interface RepoChangelog {
  readonly lines: string[];
  /** Toutes ses PR, y compris celles qui n'ont pas de ligne (« Aucun changement visible »). */
  readonly numbers: Set<number>;
  /** Au moins une phrase de changelog (pas seulement des titres « (sans changelog) »). */
  hasPhrase: boolean;
}

function changelogsByRepo(merged: readonly MergedPullRequest[]): Map<string, RepoChangelog> {
  const byRepo = new Map<string, RepoChangelog>();
  for (const pr of merged) {
    const repo = byRepo.get(pr.repo) ?? { lines: [], numbers: new Set(), hasPhrase: false };
    byRepo.set(pr.repo, repo);
    repo.numbers.add(pr.number);
    const changelog = extractChangelog(pr.body);
    if (changelog !== undefined && isNoVisibleChange(changelog)) continue;
    const text =
      changelog === undefined
        ? `${safeText(truncate(oneLine(pr.title)))} (sans changelog)`
        : safeText(truncateChangelog(oneLine(changelog)));
    repo.lines.push(`- ${text} (${link(pr.number, undefined, pr.url)})`);
    repo.hasPhrase ||= changelog !== undefined;
  }
  return byRepo;
}

/** Lignes d'un dépôt : changelogs, commits, PR, issues, créations, branches supprimées. */
function repoLines(list: readonly GitHubEvent[], changelog?: RepoChangelog): string[] {
  return [
    ...(changelog?.lines ?? []),
    ...pushLines(
      list.filter((e): e is PushEvent => e.kind === 'push'),
      changelog?.hasPhrase !== true,
    ),
    ...list
      .filter((e): e is PullRequestEvent => e.kind === 'pull_request')
      .filter((e) => changelog?.numbers.has(e.number) !== true)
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
    ...deletedBranchLines(list.filter((e): e is BranchDeletedEvent => e.kind === 'branch_deleted')),
  ];
}

function othersIssueLine(issue: OthersIssue): string {
  const kind = issue.kind === 'issue' ? 'Issue' : 'PR';
  return (
    `- ${kind} de ${escapeMarkdown(issue.author)} sur ${escapeMarkdown(issue.repo)} : ` +
    link(issue.number, issue.title, issue.url)
  );
}

/** Étoiles et forks regroupés par dépôt, sans les comptes : « - octo/a : 3 étoiles, 1 fork ». */
function starsAndForks(others: OthersActivity | undefined): string[] {
  if (others === undefined) return [];
  const byRepo = new Map<string, { stars: number; forks: number }>();
  const bump = (repo: string, key: 'stars' | 'forks') => {
    const counts = byRepo.get(repo) ?? { stars: 0, forks: 0 };
    counts[key]++;
    byRepo.set(repo, counts);
  };
  for (const star of others.stars) bump(star.repo, 'stars');
  for (const fork of others.forks) bump(fork.repo, 'forks');
  return [...byRepo.keys()]
    .sort((a, b) => a.localeCompare(b))
    .map((repo) => {
      const { stars, forks } = byRepo.get(repo) ?? { stars: 0, forks: 0 };
      const parts = [
        ...(stars > 0 ? [plural(stars, 'étoile', 'étoiles')] : []),
        ...(forks > 0 ? [plural(forks, 'fork', 'forks')] : []),
      ];
      return `- ${escapeMarkdown(repo)} : ${parts.join(', ')}`;
    });
}

function pushLines(pushes: readonly PushEvent[], showMessages: boolean): string[] {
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

  const messages = (showMessages ? detailed : [])
    .flatMap((p) => p.commits?.messages ?? [])
    .filter((m) => m.trim() !== '')
    .slice(0, MESSAGES_SHOWN);
  return [
    `- ${parts.join(', ')}`,
    ...messages.map((m) => `  - ${escapeMarkdown(truncate(m, MAX_COMMIT_TEXT))}`),
  ];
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

/** URL de lien acceptée : github.com, sans espace, parenthèse ni chevron qui fermerait le lien. */
const SAFE_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.\-/]+$/;

/**
 * Lien masqué, sans chevrons : dans un champ d'embed, il n'y a pas d'aperçu à empêcher. Une URL
 * hors de {@link SAFE_URL} donne le texte seul, sans lien.
 */
function link(number: number, title: string | undefined, url: string): string {
  const text = title === undefined ? `#${String(number)}` : `#${String(number)} ${title}`;
  const label = safeText(truncate(text));
  return SAFE_URL.test(url) ? `[${label}](${url})` : label;
}

/**
 * Texte de tiers sans mise en forme, mention ni lien : `://` est coupé par une espace sans chasse,
 * sinon Discord rendrait une URL nue cliquable (et un titre créerait un lien dans le texte du lien).
 */
function safeText(text: string): string {
  return escapeMarkdown(text).replace(/:\/\//g, ':\u200b//');
}

/** Sauts de ligne, tabulations et caractères de contrôle remplacés par une espace. */
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

function plural(count: number, one: string, other: string): string {
  return `${String(count)} ${count > 1 ? other : one}`;
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Coupe à `max` graphèmes : un emoji n'est jamais coupé en deux. */
function truncate(text: string, max = MAX_TEXT): string {
  const parts = Array.from(graphemes.segment(text), (s) => s.segment);
  return parts.length > max ? `${parts.slice(0, max - 1).join('')}…` : text;
}

/**
 * Coupe à {@link MAX_CHANGELOG} caractères comptés comme le contrôle CI (points de code), entre deux
 * graphèmes. Échappée et suivie de son lien, une phrase tient ainsi toujours dans un champ de 1024.
 */
function truncateChangelog(text: string): string {
  if (Array.from(text).length <= MAX_CHANGELOG) return text;
  let kept = '';
  let length = 0;
  for (const { segment } of graphemes.segment(text)) {
    length += Array.from(segment).length;
    if (length >= MAX_CHANGELOG) break;
    kept += segment;
  }
  return `${kept.trimEnd()}…`;
}
