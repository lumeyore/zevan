/**
 * Pure frontend semantic icon classification with functional-first priority
 * shared across MCP services and Skills cards/rows.
 */

export type SemanticDomain =
  | 'todo'
  | 'calendar'
  | 'contact'
  | 'minutes'
  | 'mail'
  | 'event'
  | 'sheet'
  | 'drive'
  | 'database'
  | 'security'
  | 'observability'
  | 'browser'
  | 'design'
  | 'doc'
  | 'writing'
  | 'knowledge'
  | 'cloud'
  | 'code'
  | 'collab';

export type SemanticIconKey =
  | SemanticDomain
  | 'mcp-http'
  | 'mcp-stdio'
  | 'mcp-docker'
  | 'skill-sparkle';

type DomainRule = readonly [SemanticDomain, RegExp];
type RuleSpec = readonly [SemanticDomain, string, string];

function compileRules(specs: readonly RuleSpec[]): readonly DomainRule[] {
  return specs.map(([domain, en, zhHex]) => {
    const zh = zhHex.replace(/[0-9a-f]{4}/g, (h) => String.fromCharCode(Number.parseInt(h, 16)));
    return [domain, new RegExp(`(?:^|[\\s/_.-])(?:${en})(?:$|[\\s/_.-])|${zh}`, 'i')];
  });
}

/** Specific functional domains evaluated strictly before collaboration platform brand fallbacks */
const FUNCTIONAL_RULES = compileRules([
  [
    'todo',
    'todos?|tasks?|checklist|okr|kanban|jira|linear|issue|approval',
    '5f85529e|4efb52a1|6e055355|5ba16279',
  ],
  [
    'minutes',
    'minutes?|voice|mic|audio|speech|asr|tts|transcri\\w*|record\\w*',
    '(?:542c|5999)8bb0|8bed97f3|9ea6514b98ce|5f5597f3|97f39891',
  ],
  [
    'calendar',
    'calendar|schedule|meeting|booking|reminder',
    '65e5(?:5386|7a0b)|4f1a8bae|98847ea6|63d09192',
  ],
  [
    'contact',
    'contacts?|users?|people|member|directory|org\\w*|dept|department|staff|hr',
    '901a8baf5f55|80547cfb4eba|4eba5458|90e895e8|7ec47ec7',
  ],
  ['mail', 'e?mail|gmail|outlook|smtp|imap|inbox', '90ae(?:4ef6|7bb1)'],
  [
    'browser',
    'browser|cua|gui|playwright|puppeteer|chrom\\w*|dom|scrap\\w*|crawl\\w*|webpage|screenshot',
    '6d4f89c85668|7f519875|684c9762|629353d6|722c866b',
  ],
  [
    'event',
    'events?|webhooks?|triggers?|hooks?|automation|workflow|cron|queue|stream|k2',
    '4e8b4ef6|89e653d1|81ea52a85316|5de54f5c6d41',
  ],
  ['sheet', '(?:spread)?sheets?|bitable|airtable|excel|csv|table|grid', '8868683c|591a7ef48868'],
  [
    'drive',
    'g?drive|files?|folders?|filesystem|fs|storage|bucket|r2|s3|oss|backup',
    '(?:4e91|7f51)76d8|65874ef6|5b5850a8|59074efd',
  ],
  [
    'database',
    'database|db|sql|postgres\\w*|mysql|sqlite|redis|mongo\\w*|supabase|prisma|basin|iceberg|d1|kv|cache',
    '6570636e5e93|67e58be2|7f135b58',
  ],
  [
    'security',
    'security|turnstile|captcha|o?auth|jwt|rbac|acl|vault|secret|firewall|zero.trust|sase|tls|ssl|encrypt|guard|audit|verify|cloudflare.one',
    '5b895168|68219a8c|92746743|8ba48bc1|52a05bc6|5ba18ba1|67439650',
  ],
  [
    'observability',
    'perf\\w*|profil\\w*|lighthouse|vitals?|metrics?|monitor\\w*|telemetry|trac\\w*|logs?|sentry|grafana|benchmark|diagnostic|chart',
    '602780fd|76d163a7|52566790|63076807|94fe8def|544a8b66|89c26d4b',
  ],
  [
    'design',
    'design|canva|figma|g?slides?|deck|pptx?|ui|ux|motion|animat\\w*|css|svg|icon|brand|video|image|canvas|poster|artifact|diagram|mermaid',
    '8bbe8ba1|52a8(?:6548|753b)|89c69891|6d7762a5|5e7b706f7247|6f14793a|753b5e03',
  ],
  [
    'doc',
    'docs?x?|document\\w*|wiki|notes?|markdown|md|readme|notion|obsidian|kb|guide|spec',
    '65876863|77e58bc65e93|7b148bb0|624b518c',
  ],
  [
    'writing',
    'qu.ai.wei|humanize|writ\\w*|cowriter|copywriting|article|polish|rewrite|blog|translat\\w*|summar\\w*|report|xhs',
    '51994f5c|6da68272|53bb\\s*ai\\s*5473|65395199|6587(?:6848|7ae0)|7ffb8bd1|603b7ed3',
  ],
  [
    'knowledge',
    '(?:open)?viking|memory|knowledge|rag|search|exa|tavily|perplexity|fetch|research|context|index',
    '8bb05fc6|(?:68c0|641c)7d22|8c037814|4e0a4e0b6587',
  ],
  [
    'cloud',
    'cloudflare|workers?|wrangler|vercel|aws|azure|gcp|cloud|deploy\\w*|serverless|durable.objects?|sandbox|k8s|docker|podman|container|cdn|edge',
    '4e91(?:670d|7aef)|90e87f72|5bb95668|96c67fa4',
  ],
  [
    'code',
    'review|code|git\\w*|pr|commit|diff|ide|vscode|cursor|lint|biome|eslint|refactor|debug\\w*|sdk|cli|test\\w*|vitest|ci|repo',
    '4ee37801|5ba167e5|7f167a0b|91cd6784|8c038bd5|53556d4b|4ed35e93',
  ],
]);

/** Collaboration platform brand fallbacks evaluated only when no specific functional domain matches */
const PLATFORM_FALLBACK_RULES = compileRules([
  [
    'collab',
    'feishu|lark|slack|discord|telegram|wechat|dingtalk|teams|im|chat|messag\\w*|notif\\w*|swarm|teamwork',
    '98de4e66|94899489|5fae4fe1|6d88606f|901a77e5|534f4f5c|804a5929',
  ],
]);

export interface SemanticIconMatch {
  domain: SemanticDomain | null;
  iconKey: SemanticIconKey;
  isFallback: boolean;
}

export interface McpSemanticIconInput {
  name: string;
  description?: string | null;
  command?: string | null;
  args?: readonly string[] | null;
  url?: string | null;
  transport?: string | null;
}

export interface SkillSemanticIconInput {
  name?: string | null;
  description?: string | null;
  tags?: readonly string[] | null;
}

/** Deterministic unsigned 32-bit FNV-1a hash shared with skill tag palette assignment */
export function hashSemanticSeed(seed: string): number {
  const normalized = seed.trim().toLowerCase() || 'default';
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function matchBestInGroup(
  rules: readonly DomainRule[],
  primary: string,
  secondary: string,
): DomainRule | null {
  let best: DomainRule | null = null;
  let bestScore = 0;
  for (const rule of rules) {
    let score = 0;
    if (primary && rule[1].test(primary)) score += 3;
    if (secondary && rule[1].test(secondary)) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = rule;
    }
  }
  return best;
}

function matchDomain(primary: string, secondary: string): DomainRule | null {
  return (
    matchBestInGroup(FUNCTIONAL_RULES, primary, secondary) ??
    matchBestInGroup(PLATFORM_FALLBACK_RULES, primary, secondary)
  );
}

const DOCKER_RE = /(?:^|[\\/])(?:docker|podman)(?:\.exe)?$/i;

/** Resolves semantic icon for an MCP service with functional-first priority and transport fallback */
export function resolveMcpSemanticIcon(input: McpSemanticIconInput): SemanticIconMatch {
  const primary = input.name.trim();
  const secondary = [input.description, input.command, input.args?.join(' '), input.url]
    .filter(Boolean)
    .join(' ');
  const matched = matchDomain(primary, secondary);
  if (matched) {
    return { domain: matched[0], iconKey: matched[0], isFallback: false };
  }
  const cmd = (input.command ?? '').trim();
  const isDocker =
    DOCKER_RE.test(cmd) || Boolean(input.args?.some((arg) => DOCKER_RE.test(arg.trim())));
  const transport = (input.transport ?? '').trim().toLowerCase();
  const iconKey: SemanticIconKey = isDocker
    ? 'mcp-docker'
    : transport === 'http' || transport === 'sse' || input.url?.trim()
      ? 'mcp-http'
      : 'mcp-stdio';
  return { domain: null, iconKey, isFallback: true };
}

/** Resolves semantic icon for a skill with functional-first priority and sparkle fallback */
export function resolveSkillSemanticIcon(input: SkillSemanticIconInput): SemanticIconMatch {
  const primary = [input.name, input.tags?.join(' ')].filter(Boolean).join(' ').trim();
  const matched = matchDomain(primary, (input.description ?? '').trim());
  if (matched) {
    return { domain: matched[0], iconKey: matched[0], isFallback: false };
  }
  return {
    domain: null,
    iconKey: 'skill-sparkle',
    isFallback: true,
  };
}
