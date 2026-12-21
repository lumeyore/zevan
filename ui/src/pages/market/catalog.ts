import { apiRequest } from '@/lib/api';
import { sanitizeWebUrl } from '@/lib/git-url';

export type Kind = 'skills' | 'mcp';
export type Source = { id: string; name: string; url: string; homepage?: string };
export type MarketDraft = { config: string; required: string[] };
export type MarketStats = {
  downloads?: number;
  stars?: number;
  views?: number;
};
export type Item = {
  name: string;
  description: string;
  author: string;
  logo?: string;
  marketUrl?: string;
  source?: string;
  subpath?: string;
  download?: string;
  digest?: string;
  format?: string;
  detail?: string;
  config?: string;
  required?: string[];
  license?: string;
  category?: string;
  stats?: MarketStats;
};

export const PAGE_SIZE_OPTIONS = [12, 24, 36, 48] as const;
export type PageSizeOption = (typeof PAGE_SIZE_OPTIONS)[number];
export const DEFAULT_PAGE_SIZE: PageSizeOption = 24;
export const pageSize = DEFAULT_PAGE_SIZE;

/** Return server-fixed page size when a source does not support configurable page sizes */
export function fixedPageSize(src: Pick<Source, 'id'>): number | undefined {
  return src.id === 'skill0' ? 12 : undefined;
}

export const defaults: Record<Kind, Source[]> = {
  skills: [
    {
      id: 'ms',
      name: 'ModelScope',
      url: 'https://modelscope.cn/openapi/v1/skills',
      homepage: 'https://www.modelscope.cn/skills',
    },
    {
      id: 'tencent',
      name: 'SkillHub',
      url: 'https://api.skillhub.cn/api/skills',
      homepage: 'https://skillhub.tencent.com',
    },
    {
      id: 'clawhub',
      name: 'ClawHub',
      url: 'https://cn.clawhub-mirror.com/api/v1/search',
      homepage: 'https://cn.clawhub-mirror.com',
    },
    {
      id: 'cocoloop',
      name: 'CocoLoop',
      url: 'https://api.cocoloop.cn/api/v1/store/skills',
      homepage: 'https://hub.cocoloop.cn',
    },
    {
      id: 'skill0',
      name: 'Skill0',
      url: 'https://skill0.io/api/skills',
      homepage: 'https://skill0.io',
    },
    {
      id: 'vercel',
      name: 'Vercel',
      url: 'https://vercel.com/.well-known/agent-skills/index.json',
      homepage: 'https://vercel.com',
    },
    {
      id: 'cf',
      name: 'Cloudflare',
      url: 'https://developers.cloudflare.com/.well-known/agent-skills/index.json',
      homepage: 'https://developers.cloudflare.com',
    },
  ],
  mcp: [
    {
      id: 'registry',
      name: 'MCP Registry',
      url: 'https://registry.modelcontextprotocol.io/v0.1/servers',
      homepage: 'https://registry.modelcontextprotocol.io',
    },
    {
      id: 'ms',
      name: 'ModelScope',
      url: 'https://modelscope.cn/openapi/v1/mcp/servers',
      homepage: 'https://www.modelscope.cn/mcp',
    },
  ],
};

/** Validate and normalize a public HTTPS URL */
export function https(raw: unknown, base?: string) {
  if (typeof raw !== 'string' || !raw.trim()) return;
  try {
    const url = new URL(raw, base);
    if (url.protocol === 'https:' && sanitizeWebUrl(url.href)) return url.href;
  } catch {
    return;
  }
}

/** Validate a user-entered custom catalog URL */
export function validDirectory(raw: string) {
  const url = https(raw);
  if (!url || url.length > 4096 || url.includes('#')) return;
  const { hostname, port } = new URL(url);
  if (port || !hostname.includes('.') || /(?:\.local|\.localhost|\.\d+|\.)$/.test(hostname)) return;
  return url;
}

type Dict = Record<string, unknown>;
const isPlainObject = (v: unknown): v is Dict =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const obj = (v: unknown): Dict => (isPlainObject(v) ? v : {});
const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 4096) : '');
const idStr = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v));
const array = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const posInt = (v: unknown): number | undefined => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : Number.NaN;
  if (!Number.isFinite(n)) return undefined;
  const floored = Math.floor(n);
  return floored >= 1 ? floored : undefined;
};
export function firstPosInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = posInt(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}
function buildStats(raw: {
  downloads?: unknown;
  stars?: unknown;
  views?: unknown;
}): MarketStats | undefined {
  const downloads = posInt(raw.downloads);
  const stars = posInt(raw.stars);
  const views = posInt(raw.views);
  if (downloads === undefined && stars === undefined && views === undefined) return undefined;
  return {
    ...(downloads !== undefined ? { downloads } : {}),
    ...(stars !== undefined ? { stars } : {}),
    ...(views !== undefined ? { views } : {}),
  };
}
const idPattern = /^@?[\w-][\w.-]*\/[\w-][\w.-]*$/;
const pkgPattern = /^(?:@[\w.-]+\/)?[a-zA-Z0-9][\w.-]*(?:@[\w.+-]+)?$/;
const envKeyPattern = /^[A-Za-z_][\w]*$/;
const headerKeyPattern = /^[\w-]+$/;
const shellMetaPattern = /[;&|`$<>()\r\n]/;
const placeholderPattern = /\$\{([A-Za-z_][\w]*)\}/g;
const PROTO_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CLAWHUB_MAX_LIMIT = 20;

/** Normalize transport type labels across registry and provider spellings */
function normalizeMcpType(raw: unknown): string {
  return str(raw)
    .toLowerCase()
    .replace(/[-_\s]+/g, '');
}

/** Merge extra required field names without duplicating existing keys */
function mergeRequiredKeys(base: string[], extra: string[], caseInsensitive: boolean): string[] {
  const out = [...base];
  const seen = new Set(base.map((k) => (caseInsensitive ? k.toLowerCase() : k)));
  for (const key of extra) {
    const norm = caseInsensitive ? key.toLowerCase() : key;
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(key);
  }
  return out;
}

/** Extract safe env or header key names from ModelScope server_config.parameters */
function extractParameterKeys(rawParams: unknown, remote: boolean): string[] {
  if (!isPlainObject(rawParams)) return [];
  const prefix = remote ? 'header_' : 'env_';
  const pattern = remote ? headerKeyPattern : envKeyPattern;
  const keys: string[] = [];
  for (const rawKey of Object.keys(rawParams)) {
    if (!rawKey.startsWith(prefix)) continue;
    const stripped = rawKey.slice(prefix.length);
    if (!stripped || PROTO_KEYS.has(stripped) || !pattern.test(stripped)) continue;
    keys.push(stripped);
  }
  return keys;
}

// Derive only field names from untrusted metadata; values must be entered locally
function requirements(raw: unknown, headers: boolean): string[] | undefined {
  if (raw == null) return [];
  if (!Array.isArray(raw)) return;
  const keys = new Set<string>();
  const pattern = headers ? headerKeyPattern : envKeyPattern;
  for (const candidate of raw) {
    const field = obj(candidate);
    if (
      field.isRequired !== true &&
      !Object.values(obj(field.variables)).some((v) => obj(v).isRequired === true)
    )
      continue;
    const name = str(field.name);
    if (name !== field.name || !pattern.test(name) || PROTO_KEYS.has(name)) return;
    keys.add(name);
  }
  return [...keys];
}

function draft(name: string, def: Dict, required: string[]): MarketDraft {
  return { config: JSON.stringify({ mcpServers: { [name]: def } }, null, 2), required };
}

function mcpDraft(record: Dict): MarketDraft | undefined {
  const name =
    str(record.name)
      .split('/')
      .pop()
      ?.replace(/[^\w-]/g, '-') || 'service';
  for (const remote of array(record.remotes).map(obj)) {
    const url = https(remote.url);
    const required = requirements(remote.headers, true);
    const normType = normalizeMcpType(remote.type);
    if (
      url &&
      !str(remote.url).includes('{') &&
      required &&
      (normType === 'streamablehttp' || normType === 'sse' || normType === 'http')
    )
      return draft(name, { type: normType === 'sse' ? 'sse' : 'http', url }, required);
  }
  for (const pkg of array(record.packages).map(obj)) {
    const npm = pkg.registryType === 'npm';
    const version = str(pkg.version);
    const required = requirements(pkg.environmentVariables, false);
    const command = npm ? 'npx' : 'uvx';
    // Templates and launcher flags are not safe to infer; skip incompatible entries
    if (
      (!npm && pkg.registryType !== 'pypi') ||
      !pkgPattern.test(str(pkg.identifier)) ||
      pkg.registryBaseUrl ||
      !/^[0-9][\w.+-]*$/.test(version) ||
      !required ||
      (pkg.transport != null && obj(pkg.transport).type !== 'stdio') ||
      (pkg.runtimeHint && pkg.runtimeHint !== command) ||
      [pkg.runtimeArguments, pkg.packageArguments].some(
        (args) =>
          args != null &&
          (!Array.isArray(args) ||
            args.some((v) => obj(v).isRequired !== false || obj(v).value != null)),
      )
    )
      continue;
    return draft(
      name,
      { command, args: [str(pkg.identifier) + (npm ? '@' : '==') + version] },
      required,
    );
  }
}

/** Parse ModelScope server_config entries with safe CLI and transport normalization */
function modelConfig(record: Dict): MarketDraft | undefined {
  for (const cfg of array(record.server_config)) {
    const cfgObj = obj(cfg);
    for (const [name, raw] of Object.entries(obj(cfgObj.mcpServers))) {
      if (!/^[a-zA-Z0-9][\w-]*$/.test(name)) continue;
      const def = obj(raw);
      const remote = !!def.url;
      const fields = remote ? def.headers : def.env;
      if (fields != null && !isPlainObject(fields)) continue;
      const baseRequired = requirements(
        Object.keys(obj(fields)).map((key) => ({ name: key, isRequired: true })),
        remote,
      );
      if (!baseRequired) continue;
      const normType = normalizeMcpType(def.type);

      if (remote) {
        const url = https(def.url);
        const hasOtherEnv =
          def.env != null && (!isPlainObject(def.env) || Object.keys(def.env).length > 0);
        if (
          url &&
          !str(def.url).includes('{') &&
          !def.command &&
          !hasOtherEnv &&
          (!normType || ['http', 'sse', 'streamablehttp'].includes(normType))
        ) {
          const required = mergeRequiredKeys(
            baseRequired,
            extractParameterKeys(cfgObj.parameters, true),
            true,
          );
          return draft(name, { url, type: normType === 'sse' ? 'sse' : 'http' }, required);
        }
        continue;
      }

      const cmd = str(def.command);
      const hasOtherHeaders =
        def.headers != null && (!isPlainObject(def.headers) || Object.keys(def.headers).length > 0);
      if (!['npx', 'uvx'].includes(cmd) || hasOtherHeaders || (normType && normType !== 'stdio'))
        continue;

      const rawArgs = array(def.args);
      if (!rawArgs.length || !rawArgs.every((v): v is string => typeof v === 'string')) continue;
      const trimmedArgs = rawArgs.map((v) => v.trim()).filter(Boolean);
      let startIdx = 0;
      while (startIdx < trimmedArgs.length && trimmedArgs[startIdx] === '-y') startIdx += 1;
      const args = trimmedArgs.slice(startIdx);
      if (!args.length || args.length > 32 || !pkgPattern.test(args[0])) continue;

      const argVars: string[] = [];
      let safe = true;
      for (const arg of args) {
        if (arg.length > 2048) {
          safe = false;
          break;
        }
        const withoutVars = arg.replace(placeholderPattern, (_m, varName: string) => {
          if (!PROTO_KEYS.has(varName)) argVars.push(varName);
          return '';
        });
        if (shellMetaPattern.test(withoutVars)) {
          safe = false;
          break;
        }
      }
      if (!safe) continue;

      const required = mergeRequiredKeys(
        baseRequired,
        [...extractParameterKeys(cfgObj.parameters, false), ...argVars],
        false,
      );
      return draft(name, { command: cmd, args }, required);
    }
  }
}

function clawhubEntry(data: Dict): Item | undefined {
  const slug = str(data.slug);
  const meta = obj(data.metaContent);
  const name = str(data.displayName) || slug;
  if (!name) return;
  const owner = str(data.ownerHandle) || str(meta.owner);
  const version = str(data.version);
  const stats = buildStats({
    downloads: firstPosInt(data.downloads, data.installs, meta.downloads),
    stars: firstPosInt(data.stars, data.github_stars, meta.stars),
    views: firstPosInt(data.views, data.view_count),
  });
  return {
    name,
    description: str(meta.DisplayDescription) || str(data.summary) || str(data.description),
    author: owner,
    license: str(data.license),
    logo: https(data.logo_url || data.iconUrl || data.logo),
    marketUrl: slug
      ? `https://cn.clawhub-mirror.com/${encodeURIComponent(owner || 'skill')}/${encodeURIComponent(slug)}`
      : undefined,
    source: undefined,
    download: slug
      ? `https://cn.clawhub-mirror.com/api/v1/download?slug=${encodeURIComponent(slug)}${version ? `&version=${encodeURIComponent(version)}` : ''}`
      : undefined,
    ...(stats ? { stats } : {}),
  };
}

function cocoloopEntry(data: Dict): Item | undefined {
  const id = idStr(data.id);
  const name = str(data.name) || str(data.display_name) || str(data.title) || id;
  if (!name) return;
  const category = str(data.category) || undefined;
  const stats = buildStats({
    downloads: data.downloads,
    stars: firstPosInt(data.github_stars, data.favorites, data.likes, data.stars),
    views: firstPosInt(data.views, data.view_count),
  });
  return {
    name,
    description: str(data.brief) || str(data.subtitle) || str(data.description),
    author: str(data.author) || str(data.owner),
    license: str(data.license),
    // Ignore emoji icon fields and accept only absolute HTTPS image URLs
    logo: https(data.logo_url || data.iconUrl || data.logo),
    marketUrl: id ? `https://hub.cocoloop.cn/skills/${encodeURIComponent(id)}` : undefined,
    source: undefined,
    download: https(data.download_url),
    ...(category ? { category } : {}),
    ...(stats ? { stats } : {}),
  };
}

function skill0Entry(data: Dict, english: boolean): Item | undefined {
  const id = idStr(data.id);
  const name = str(data.display_name) || str(data.title) || str(data.name) || id;
  if (!name) return;
  const githubUrl = str(data.githubUrl);
  const download = id
    ? `https://skill0.io/api/skills/${encodeURIComponent(id)}/download`
    : undefined;
  const stats = buildStats({
    stars: data.stars,
    downloads: firstPosInt(data.downloads, data.installs),
  });
  return {
    name,
    description: str(data.description) || str(data.summary),
    author: str(data.author) || str(data.authorName) || str(data.developer) || str(data.owner),
    license: str(data.license),
    logo: https(data.logo_url || data.iconUrl || data.logo || data.authorAvatar),
    marketUrl: id
      ? `https://skill0.io/${english ? 'en' : 'zh'}/skills/${encodeURIComponent(id)}`
      : undefined,
    source: githubUrl.startsWith('https://') ? https(githubUrl) : undefined,
    download,
    format: download ? 'skill0-json' : undefined,
    ...(stats ? { stats } : {}),
  };
}

function entry(raw: unknown, kind: Kind, src: Source, english: boolean): Item | undefined {
  const row = obj(raw);
  const data = 'server' in row ? obj(row.server) : row;
  if (kind === 'skills') {
    if (src.id === 'clawhub') return clawhubEntry(data);
    if (src.id === 'cocoloop') return cocoloopEntry(data);
    if (src.id === 'skill0') return skill0Entry(data, english);
  }
  const id = str(data.id);
  const slug = str(data.slug);
  const ms = src.id === 'ms' && idPattern.test(id);
  const local = english ? obj(obj(data.locales).en) : {};
  const name = str(data.display_name) || str(local.name) || str(data.title) || str(data.name) || id;
  if (!name) return;
  const result: Item = {
    name,
    description: str(local.description) || str(data.description),
    license: str(data.license),
    author:
      str(data.developer) ||
      str(data.owner) ||
      str(data.publisher) ||
      str(data.ownerName) ||
      str(data.name).split('/').slice(0, -1).join('/') ||
      id.split('/')[0],
    source:
      https(data.source_url) ||
      https(data.sourceUrl) ||
      https(obj(data.repository).url) ||
      https(data.homepage) ||
      https(data.websiteUrl),
    logo: https(
      data.logo_url || data.iconUrl || data.logo || obj(array(data.icons)[0]).src,
      src.url,
    ),
  };
  if (kind === 'mcp') {
    if (ms) {
      result.detail = `${src.url}/${id}`;
      result.marketUrl = `https://www.modelscope.cn/mcp/servers/${id}`;
      const firstCat = str(array(data.categories)[0]) || str(data.category);
      if (firstCat) result.category = firstCat;
      const stats = buildStats({
        views: data.view_count,
        stars: firstPosInt(data.github_stars, data.stars),
        downloads: data.downloads,
      });
      if (stats) result.stats = stats;
    }
    Object.assign(result, mcpDraft(data));
  } else if (ms) {
    result.marketUrl = `https://www.modelscope.cn/skills/${id}`;
    result.download = `https://www.modelscope.cn/skills/${id}/archive/zip/master`;
    const cat = str(data.category);
    if (cat) result.category = cat;
    const stats = buildStats({
      downloads: data.downloads,
      views: data.view_count,
      stars: firstPosInt(data.likes, data.stars),
    });
    if (stats) result.stats = stats;
  } else if (src.id === 'tencent') {
    const ns = obj(data.namespace);
    const handle = str(ns.handle);
    const pubSlug = str(ns.publicSlug) || slug;
    if (handle && pubSlug) {
      result.marketUrl = `https://skillhub.cn/skills/${encodeURIComponent(handle)}/${encodeURIComponent(pubSlug)}`;
    } else if (slug) {
      result.marketUrl = `https://skillhub.cn/skills/${encodeURIComponent(slug)}`;
    }
    const cat = str(data.category);
    if (cat) result.category = cat;
    const stats = buildStats({
      downloads: firstPosInt(data.downloads, data.installs),
      stars: data.stars,
    });
    if (stats) result.stats = stats;
    // Discard api.skillhub.cn homepage URLs that return HTTP 405 on GET
    result.source = https(data.upstream_url);
    if (slug && obj(data.labels).pricing_type !== 'paid') {
      const q = new URLSearchParams({ slug });
      if (str(data.version)) q.set('version', str(data.version));
      result.download = `https://api.skillhub.cn/api/v1/download?${q}`;
    }
  } else {
    result.download = https(data.url || data.download_url, src.url);
    result.format = str(data.type) || undefined;
    result.digest = data.digest === undefined ? undefined : str(data.digest) || 'invalid';
    if (!result.source && result.download?.startsWith('https://github.com/'))
      result.source = result.download.split('/').slice(0, 5).join('/');
  }
  return result;
}

function modelscopeDolphinEntry(data: Dict, english: boolean): Item | undefined {
  const ownerPath = str(data.Path) || str(data.Owner);
  const slugName = str(data.Name);
  const id = ownerPath && slugName ? `${ownerPath}/${slugName}` : '';
  if (!id || !idPattern.test(id)) return;
  const org = obj(data.Organization);
  const l1 = obj(data.L1);
  const category = str(l1.CatalogID) || undefined;
  const stats = buildStats({
    downloads: data.DownloadCount,
    views: data.Visits,
    stars: firstPosInt(data.Likes, data.SourceStar),
  });
  return {
    name: str(data.DisplayName) || slugName || id,
    description:
      (english ? str(data.DescriptionEn) : '') || str(data.Description) || str(data.DescriptionEn),
    author:
      str(data.SourceDeveloper) ||
      str(org.FullName) ||
      str(data.NickName) ||
      str(data.Owner) ||
      ownerPath,
    license: str(data.License),
    logo: https(data.SourceAvatar) || https(org.Avatar),
    source: https(data.SourceURL),
    marketUrl: `https://www.modelscope.cn/skills/${id}`,
    download: `https://www.modelscope.cn/skills/${id}/archive/zip/master`,
    ...(category ? { category } : {}),
    ...(stats ? { stats } : {}),
  };
}

/** Parse a raw market catalog response into normalized items and pagination state */
export function parseCatalog(
  raw: unknown,
  kind: Kind,
  src: Source,
  query: string,
  page: number,
  english: boolean,
  registry = src.id === 'registry',
  size: number = DEFAULT_PAGE_SIZE,
) {
  const rawObj = obj(raw);
  const root = obj(rawObj.data ?? rawObj.Data ?? raw);
  if (kind === 'skills' && src.id === 'ms' && Array.isArray(root.SkillList)) {
    const items = root.SkillList.map((r) => modelscopeDolphinEntry(obj(r), english)).filter(
      (x): x is Item => !!x,
    );
    const total = Number(root.TotalCount ?? root.total ?? 0);
    return { items, cursor: '', more: page * size < total && page < 100 };
  }
  const list =
    kind === 'skills'
      ? src.id === 'clawhub'
        ? root.results
        : src.id === 'cocoloop'
          ? root.items
          : root.skills
      : (root.servers ?? root.mcp_server_list);
  if (!Array.isArray(list)) throw new Error('Unsupported catalog');
  const all = list.map((r) => entry(r, kind, src, english)).filter((x): x is Item => !!x);

  if (kind === 'skills' && src.id === 'clawhub') {
    const cursor = str(root.nextMarker);
    return { items: all, cursor, more: !!cursor };
  }
  if (kind === 'skills' && src.id === 'cocoloop') {
    return { items: all, cursor: '', more: page * size < Number(root.total) };
  }
  if (kind === 'skills' && src.id === 'skill0') {
    return { items: all, cursor: '', more: obj(root.pagination).hasNext === true };
  }

  const cursor = str(obj(root.metadata).nextCursor);
  if (registry || (kind === 'mcp' && src.id !== 'ms' && root.metadata)) {
    return { items: all, cursor, more: !!cursor };
  }
  if (src.id === 'ms' || src.id === 'tencent') {
    const total = Number(root.total ?? root.total_count);
    const maxPages = Math.max(1, Math.floor(100 / size));
    return {
      items: all,
      cursor: '',
      limited: kind === 'mcp' && src.id === 'ms' && page >= maxPages && total > size * page,
      more: page * size < total && (kind !== 'mcp' || src.id !== 'ms' || page < maxPages),
    };
  }
  const found = all.filter((x) =>
    [x.name, x.author, x.description].join(' ').toLowerCase().includes(query.toLowerCase()),
  );
  return {
    items: found.slice((page - 1) * size, page * size),
    cursor: '',
    more: found.length > page * size,
  };
}

function catalog(payload: unknown, signal?: AbortSignal) {
  return apiRequest<unknown>('/market/catalog', {
    method: 'POST',
    body: JSON.stringify(payload),
    signal,
  });
}

// A custom URL can be a static JSON file or a Registry endpoint at any path
// Do not rewrite static URLs (including signed queries) to guess the protocol
const registries = new WeakSet<Source>();

/** Fetch and normalize one page of items from a market source */
export async function fetchCatalog(
  kind: Kind,
  src: Source,
  query: string,
  page: number,
  cursor: string,
  english: boolean,
  signal: AbortSignal,
  size: number = DEFAULT_PAGE_SIZE,
  category = '',
): Promise<ReturnType<typeof parseCatalog>> {
  const effectiveSize = fixedPageSize(src) ?? size;
  const trimmedCategory = category.trim();
  const url = new URL(src.url);
  const customMcp = kind === 'mcp' && src.id !== 'ms' && src.id !== 'registry';
  const registry =
    src.id === 'registry' ||
    (customMcp && (!!cursor || registries.has(src) || /\/servers\/?$/.test(url.pathname)));
  const sp = url.searchParams;
  let requestUrl = url.href;
  if (registry) {
    sp.set('version', 'latest');
    sp.set('limit', String(effectiveSize));
    if (cursor) sp.set('cursor', cursor);
    else sp.delete('cursor');
    if (query) sp.set('search', query);
    else sp.delete('search');
    requestUrl = url.href;
  } else if (src.id === 'ms' && kind === 'skills') {
    if (trimmedCategory) {
      requestUrl = 'https://www.modelscope.cn/api/v1/dolphin/skills';
    } else {
      sp.set('page_number', String(page));
      sp.set('page_size', String(effectiveSize));
      if (query) sp.set('search', query);
      requestUrl = url.href;
    }
  } else if (src.id === 'tencent') {
    sp.set('page', String(page));
    sp.set('pageSize', String(effectiveSize));
    sp.set('sortBy', 'downloads');
    sp.set('order', 'desc');
    if (query) sp.set('keyword', query);
    if (trimmedCategory) sp.set('category', trimmedCategory);
    requestUrl = url.href;
  } else if (src.id === 'clawhub' && kind === 'skills') {
    sp.set('q', query);
    sp.set('limit', String(Math.min(effectiveSize, CLAWHUB_MAX_LIMIT)));
    if (cursor) sp.set('marker', cursor);
    else sp.delete('marker');
    requestUrl = url.href;
  } else if (src.id === 'cocoloop' && kind === 'skills') {
    sp.set('page', String(page));
    sp.set('page_size', String(effectiveSize));
    if (trimmedCategory) sp.set('tab', trimmedCategory);
    else sp.delete('tab');
    if (query) {
      sp.set('keyword', query);
      sp.delete('sort');
    } else {
      sp.set('sort', 'downloads');
      sp.delete('keyword');
    }
    requestUrl = url.href;
  } else if (src.id === 'skill0' && kind === 'skills') {
    sp.set('page', String(page));
    if (query) sp.set('search', query);
    else sp.delete('search');
    requestUrl = url.href;
  }
  const payload: Record<string, unknown> = {
    url: requestUrl,
    search: query,
    page: Math.min(page, 255),
    page_size: effectiveSize,
  };
  if (trimmedCategory && src.id === 'ms') {
    payload.category = trimmedCategory;
  }
  const raw = await catalog(payload, signal);
  const root = obj(obj(raw).data ?? raw);
  if (customMcp && root.metadata && Array.isArray(root.servers)) {
    registries.add(src);
    // Use the same version filter and page size from the first visible page onwards
    if (!registry)
      return fetchCatalog(kind, src, query, page, cursor, english, signal, size, category);
  }
  const result = parseCatalog(raw, kind, src, query, page, english, registry, effectiveSize);
  if (cursor && result.cursor === cursor) throw new Error('Repeated catalog cursor');
  return result;
}

/** Fetch detailed MCP server configuration for a deferred catalog entry */
export async function getDetail(item: Item, signal: AbortSignal): Promise<Item> {
  if (!item.detail) return item;
  const data = obj(obj(await catalog({ url: item.detail }, signal)).data);
  return {
    ...item,
    config: undefined,
    required: undefined,
    ...modelConfig(data),
    source: https(data.source_url) || item.source,
    license: str(data.license),
  };
}
