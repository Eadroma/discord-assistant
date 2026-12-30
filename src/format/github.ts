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
import { DEPENDABOT, extractChangelog, isNoVisibleChange } from './changelog.js';
import { escapeMarkdown } from './markdown.js';

export const NO_GITHUB_ACTIVITY = 'Aucune activité GitHub sur les dernières 24 h.';
const TITLE = 'Récap GitHub des dernières 24 h';
/** Titre quand les PR couvrent plus d'un jour : un récap a été manqué. */
const TITLE_SINCE_LAST = 'Récap GitHub depuis le dernier récap';
/**
 * Au-delà, un récap a été manqué (48 h au moins). En deçà, c'est un soir ordinaire, même en retard ou
 * la nuit du passage à l'heure d'hiver (25 h).
 */
const MISSED_RECAP_MS = 36 * 60 * 60 * 1000;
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
const PARTIAL = ['Changelogs', 'Liste incomplète : des PR fusionnées manquent.'] as const;
const QUIET = 'sans changement visible';

/** Récap prêt à envoyer : une ligne de résumé (aperçu de la notification) et un embed. */
export interface RecapMessage {
  readonly content: string;
  readonly embed: OwnerEmbed;
}

/** PR fusionnée du jour ; `title` et `body` sont des textes de tiers. */
export type MergedPullRequest = Pick<
  ClosedPullRequest,
  'repo' | 'number' | 'title' | 'url' | 'author' | 'body'
>;

/** PR fusionnées depuis le dernier récap, de la plus ancienne à la plus récente. */
export interface MergedWindow {
  /** Fenêtre `[since, until[` : une fusion antérieure était dans le récap précédent… */
  readonly since: Date;
  /** … et une fusion postérieure sera dans le suivant. */
  readonly until: Date;
  readonly pullRequests: readonly MergedPullRequest[];
  /** GitHub n'a pas renvoyé toutes les PR : le récap le dit. */
  readonly truncated?: boolean;
}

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
 * `merged` ajoute en tête de chaque dépôt la phrase « ## Changelog » de ses PR et remplace leurs
 * lignes d'événement ; seuls les commits hors de toute PR gardent leur titre. `undefined` (lecture
 * des PR en échec) : récap des commits seul. La ligne de résumé compte les commits de `events`,
 * les PR et les dépôts affichés.
 */
export function formatGitHubRecapEmbed(
  events: readonly GitHubEvent[],
  others?: OthersActivity,
  merged?: MergedWindow,
): RecapMessage | undefined {
  const issues = others?.issues ?? [];
  const starsForks = starsAndForks(others);
  const changelogs = changelogsByRepo(merged?.pullRequests ?? []);

  const byRepo = new Map<string, GitHubEvent[]>();
  const told = merged === undefined ? events : withoutOtherWindows(events, merged);
  for (const event of told) {
    byRepo.set(event.repo, [...(byRepo.get(event.repo) ?? []), event]);
  }
  const repoFields = [...new Set([...byRepo.keys(), ...changelogs.keys()])]
    .sort((a, b) => a.localeCompare(b))
    .map((repo) => {
      const list = byRepo.get(repo) ?? [];
      const changelog = changelogs.get(repo);
      return changelog === undefined
        ? field(escapeMarkdown(repo), repoLines(list, merged !== undefined))
        : changelogField(escapeMarkdown(repo), list, changelog);
    });

  const head = issues.length > 0 ? [field(WATCH, issues.map(othersIssueLine))] : [];
  const tail = [
    ...(merged?.truncated === true ? [field(PARTIAL[0], [PARTIAL[1]])] : []),
    ...(starsForks.length > 0 ? [field(STARS_FORKS, starsForks)] : []),
  ];
  const title =
    merged !== undefined && merged.until.getTime() - merged.since.getTime() > MISSED_RECAP_MS
      ? TITLE_SINCE_LAST
      : TITLE;
  const fields = fitFields(title, head, repoFields, tail);
  // Jamais d'embed réduit à son titre.
  if (fields.length === 0) return undefined;
  return {
    content: summary(told, repoFields.length, issues.length, others, changelogs),
    embed: { title, color: RECAP_COLOR, fields },
  };
}

/**
 * Garde `head` et `tail`, et autant de dépôts que possible : au plus 25 champs et 6000 caractères.
 * Les dépôts qui ne tiennent pas sont résumés dans un champ `Autres dépôts`.
 */
function fitFields(
  title: string,
  head: readonly EmbedField[],
  repos: readonly EmbedField[],
  tail: readonly EmbedField[],
): EmbedField[] {
  for (let shown = repos.length; shown >= 0; shown--) {
    const hidden = repos.length - shown;
    const more =
      hidden > 0 ? [field(OTHER_REPOS, [`${plural(hidden, 'dépôt', 'dépôts')} de plus`])] : [];
    const fields = [...head, ...repos.slice(0, shown), ...more, ...tail];
    if (fields.length <= EMBED_LIMITS.fields && embedLength(title, fields) <= EMBED_LIMITS.total) {
      return fields;
    }
  }
  return [...head, ...tail];
}

function embedLength(title: string, fields: readonly EmbedField[]): number {
  return fields.reduce((sum, f) => sum + f.name.length + f.value.length, title.length);
}

/** Un champ dont les lignes sont gardées tant qu'elles tiennent dans 1024, puis « … et N autres ». */
function field(name: string, lines: readonly string[]): EmbedField {
  return namedField(name, fitLines(lines, EMBED_LIMITS.fieldValue));
}

/** Nom coupé à 256, sans « \\ » isolé. */
function namedField(name: string, value: string): EmbedField {
  const shortName =
    name.length > EMBED_LIMITS.fieldName
      ? `${name.slice(0, EMBED_LIMITS.fieldName - 1).replace(/\\$/, '')}…`
      : name;
  return { name: shortName, value };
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

/**
 * Ligne de résumé : « Récap GitHub : 12 commits, 2 PR fusionnées sur 3 dépôts · 2 à regarder ». Les
 * PR comptées qui sont sans changement visible sont signalées : « 4 PR fusionnées, dont 1 sans … ».
 */
function summary(
  events: readonly GitHubEvent[],
  repos: number,
  watch: number,
  others: OthersActivity | undefined,
  changelogs: ReadonlyMap<string, RepoChangelog>,
): string {
  const commits = events.reduce(
    (sum, e) => sum + (e.kind === 'push' ? (e.commits?.count ?? 0) : 0),
    0,
  );
  // Les PR du champ de chaque dépôt : celles de la fenêtre, et les lignes « PR fusionnée ».
  const told = [...changelogs.values()];
  const merged =
    told.reduce((sum, c) => sum + c.numbers.size, 0) +
    events.filter(isMerge).filter((e) => !changelogs.get(e.repo)?.numbers.has(e.number)).length;
  const quiet = told.reduce((sum, c) => sum + c.quiet.size, 0);
  const counts = [
    ...(commits > 0 ? [plural(commits, 'commit', 'commits')] : []),
    ...(merged > 0 ? [plural(merged, 'PR fusionnée', 'PR fusionnées')] : []),
  ];
  const where = plural(repos, 'dépôt', 'dépôts');
  const counted = `${counts.join(', ')}${quiet > 0 ? `, dont ${String(quiet)} ${QUIET},` : ''}`;
  const parts = [
    ...(repos === 0
      ? []
      : [counts.length > 0 ? `${counted} sur ${where}` : `activité sur ${where}`]),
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

/** Sans les PR fusionnées hors de la fenêtre : un autre récap les raconte. */
function withoutOtherWindows(
  events: readonly GitHubEvent[],
  { since, until }: MergedWindow,
): GitHubEvent[] {
  const key = (e: PullRequestEvent): string => `${e.repo}#${String(e.number)}`;
  const elsewhere = new Set(
    events
      .filter(isMerge)
      .filter((e) => e.createdAt < since || e.createdAt >= until)
      .map(key),
  );
  return events.filter((e) => e.kind !== 'pull_request' || !elsewhere.has(key(e)));
}

/** PR fusionnées d'un dépôt depuis le dernier récap, prêtes à afficher. */
interface RepoChangelog {
  /** Une ligne par PR qui a une phrase, ou à défaut un titre « (sans changelog) ». */
  readonly lines: string[];
  /** Toutes ses PR, y compris celles sans changement visible. */
  readonly numbers: Set<number>;
  /** PR « Aucun changement visible », et toutes celles de Dependabot. */
  readonly quiet: Set<number>;
}

function changelogsByRepo(merged: readonly MergedPullRequest[]): Map<string, RepoChangelog> {
  const byRepo = new Map<string, RepoChangelog>();
  for (const pr of merged) {
    const repo = byRepo.get(pr.repo) ?? { lines: [], numbers: new Set(), quiet: new Set() };
    byRepo.set(pr.repo, repo);
    repo.numbers.add(pr.number);
    // Dependabot : jamais sa description, qui cite les notes de version de la dépendance.
    if (pr.author === DEPENDABOT) {
      repo.quiet.add(pr.number);
      continue;
    }
    const changelog = extractChangelog(pr.body);
    if (changelog !== undefined && isNoVisibleChange(changelog)) {
      repo.quiet.add(pr.number);
      continue;
    }
    const text =
      changelog === undefined
        ? `${safeText(truncate(oneLine(pr.title)))} (sans changelog)`
        : safeText(truncateChangelog(oneLine(changelog)));
    repo.lines.push(`- ${text} (${link(pr.number, undefined, pr.url)})`);
  }
  return byRepo;
}

/**
 * Champ d'un dépôt qui a des PR fusionnées : phrases, PR sans changement visible, autres lignes,
 * puis les commits. S'il dépasse 1024 caractères, les autres lignes puis les phrases sont coupées
 * (« … et N autres PR »), jamais la ligne des commits.
 */
function changelogField(
  name: string,
  list: readonly GitHubEvent[],
  { lines, numbers, quiet }: RepoChangelog,
): EmbedField {
  const quietLines =
    lines.length === 0
      ? [`Aucun changement visible (${String(quiet.size)} PR)`]
      : quiet.size > 0
        ? [`+ ${String(quiet.size)} PR ${QUIET}`]
        : [];
  const others = activityLines(
    list.filter((e) => e.kind !== 'pull_request' || !numbers.has(e.number)),
  );
  const pushes = list.filter(isPush);
  const compose = (prs: number, rest: number, commitLines: readonly string[]): string =>
    [
      ...lines.slice(0, prs),
      ...(prs < lines.length ? [`… et ${plural(lines.length - prs, 'autre', 'autres')} PR`] : []),
      ...quietLines,
      ...others.slice(0, rest),
      ...(rest < others.length ? [`… et ${plural(others.length - rest, 'autre', 'autres')}`] : []),
      ...commitLines,
    ].join('\n');

  // D'abord avec les titres de commit et au moins une phrase, sinon les comptes seuls.
  for (const [commitLines, least] of [
    [pushLines(pushes, true), Math.min(1, lines.length)],
    [pushLines(pushes, true, false), 0],
  ] as const) {
    for (let prs = lines.length; prs >= least; prs--) {
      for (let rest = others.length; rest >= 0; rest--) {
        const value = compose(prs, rest, commitLines);
        if (value.length <= EMBED_LIMITS.fieldValue) return namedField(name, value);
      }
    }
  }
  return namedField(name, '…');
}

/** Lignes d'un dépôt sans PR fusionnée : commits, puis le reste. */
function repoLines(list: readonly GitHubEvent[], outsidePrOnly: boolean): string[] {
  return [...pushLines(list.filter(isPush), outsidePrOnly), ...activityLines(list)];
}

/** PR, issues, créations, branches supprimées. */
function activityLines(list: readonly GitHubEvent[]): string[] {
  return [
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
    ...deletedBranchLines(list.filter((e): e is BranchDeletedEvent => e.kind === 'branch_deleted')),
  ];
}

function isPush(event: GitHubEvent): event is PushEvent {
  return event.kind === 'push';
}

export function isMerge(event: GitHubEvent): event is PullRequestEvent {
  return event.kind === 'pull_request' && event.action === 'merged';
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

/**
 * « N commits », puis les titres : tous, ou avec `outsidePrOnly` ceux des commits hors PR (si GitHub
 * a pu le dire). La première ligne donne alors leur nombre et celui des commits d'une PR encore
 * ouverte : « 7 commits, dont 1 hors PR et 2 sur des PR encore ouvertes ».
 */
function pushLines(pushes: readonly PushEvent[], outsidePrOnly: boolean, titles = true): string[] {
  if (pushes.length === 0) return [];
  const detailed = pushes.filter((p) => p.commits !== undefined);
  const commits = detailed.reduce((sum, p) => sum + (p.commits?.count ?? 0), 0);
  const undetailed = pushes.length - detailed.length;

  const parts: string[] = [];
  const sorted = outsidePrOnly ? detailed.map((p) => p.commits?.pullRequests) : [];
  const outside = sorted.reduce<number | undefined>(
    (sum, p) =>
      sum === undefined || p?.outsideCount === undefined ? undefined : sum + p.outsideCount,
    0,
  );
  if (detailed.length > 0) {
    // Par SHA : un commit poussé sur deux branches ne compte qu'une fois.
    const open = new Set(sorted.flatMap((p) => p?.open ?? [])).size;
    const onOpen = open > 1 ? 'sur des PR encore ouvertes' : 'sur une PR encore ouverte';
    const total = plural(commits, 'commit', 'commits');
    const some = [
      // Une partie seulement est hors PR ; rien si le nombre n'est pas sûr.
      ...(outside !== undefined && outside > 0 && outside < commits
        ? [`${String(outside)} hors PR`]
        : []),
      ...(open > 0 ? [`${String(open)} ${onOpen}`] : []),
    ];
    if (open > 0 && open === commits) parts.push(`${total} ${onOpen}`);
    else parts.push(total, ...(some.length > 0 ? [`dont ${some.join(' et ')}`] : []));
  }
  if (undetailed > 0) {
    const branches = [
      ...new Set(pushes.filter((p) => p.commits === undefined).map((p) => p.branch)),
    ];
    const where = escapeMarkdown(truncate(branches.join(', ')));
    parts.push(`${plural(undetailed, 'push sans détail', 'pushs sans détail')} (${where})`);
  }

  const messages = detailed
    .flatMap(
      (p) =>
        (outsidePrOnly ? p.commits?.pullRequests?.outside : undefined) ?? p.commits?.messages ?? [],
    )
    .filter((m) => m.trim() !== '')
    .slice(0, MESSAGES_SHOWN);
  return [
    `- ${parts.join(', ')}`,
    ...(titles ? messages : []).map((m) => `  - ${escapeMarkdown(truncate(m, MAX_COMMIT_TEXT))}`),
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

/**
 * Sauts de ligne, tabulations et caractères de contrôle remplacés par une espace ; caractères de
 * format bidirectionnels retirés (ils inverseraient l'affichage de la suite, lien compris).
 */
function oneLine(text: string): string {
  return text
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\s\p{Cc}]+/gu, ' ')
    .trim();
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
