import type {
  DockerManagedMode,
  ManagedRuntimeKind,
  ManagedUpstreamConfig,
  ResolvedLanguage,
  SleepPolicy,
  TransportKind,
  UpstreamDef,
} from '@/lib/api';
import { kvToLines, normalizeVisibilityClientList } from '@/lib/format';
import { translateForLocale } from '@/lib/locale-store';
import {
  DEFAULT_UPSTREAM_ICON_ID,
  detectWrapperTable,
  isPlainObject,
  looksLikeBareServiceObject,
  normalizeUpstreamIconValue,
  parseOptionalBoolean,
  parseOptionalEnum,
  parseOptionalInt,
  parseOptionalTrimmedString,
  parseStringArray,
  parseStringMap,
  replaceObjectKey,
  stripJsonCommentsAndTrailingCommas,
  suggestUpstreamSlug,
  validateUpstreamIconSlug,
  validateUpstreamSlug,
} from '@/lib/upstream-json-validate';

export {
  DEFAULT_UPSTREAM_ICON_ID,
  normalizeUpstreamIconValue,
  suggestUpstreamSlug,
  validateUpstreamIconSlug,
  validateUpstreamSlug,
};

export interface UpstreamFormDraft {
  // Display title
  title: string;
  // Purpose note
  description: string;
  // Custom icon identifier
  icon: string;
  // Transport protocol
  transport: TransportKind;
  // Reuse scope
  share: string;
  // Startup timeout in seconds
  startupTimeoutSec: string;
  // Enabled state
  enabled: boolean;
  // Startup command
  command: string;
  // Working directory
  cwd: string;
  // Command arguments text
  argsText: string;
  // Environment variables text
  envText: string;
  // Remote service URL
  url: string;
  // Request headers text
  headersText: string;
  // Tool allowlist text
  allowCsv: string;
  // Tool denylist text
  denyCsv: string;
  // Client visibility allowlist
  agentsOnly: string[];
  // Idle sleep policy
  sleepPolicy?: SleepPolicy;
  // Idle auto-sleep timeout in seconds
  idleSleepSec?: number;
  // Managed runtime configuration
  managed?: ManagedUpstreamConfig;
}

export interface ParsedServiceCandidate {
  // Raw service name
  rawName: string | null;
  // Normalized service name
  suggestedName: string | null;
  // Form draft values
  draft: UpstreamFormDraft;
  // Field-level validation error
  fieldError: string | null;
}

export interface FormatUpstreamJsonOnPasteOptions {
  // Preferred override service name
  overrideName?: string | null;
  // Selected key in multi-service JSON
  selectedCandidate?: string | null;
}

export interface FormattedUpstreamJsonPasteResult {
  // Text written back to editor input
  text: string;
  // Whether JSON text was formatted
  formatted: boolean;
  // Parsed result
  parsed: ParsedUpstreamJsonResult;
  // Final resolved service name
  resolvedName: string | null;
}

export type ParsedUpstreamJsonResult =
  | { kind: 'empty' }
  | { kind: 'error'; error: string }
  | {
      kind: 'multi';
      candidates: string[];
      selected: ParsedServiceCandidate | null;
    }
  | {
      kind: 'single';
      item: ParsedServiceCandidate;
    };

/** Extract recommended service name from a parsed candidate */
export function resolveCandidateServiceName(item: ParsedServiceCandidate): string | null {
  const suggested = item.suggestedName?.trim();
  if (suggested) return suggested;
  const raw = item.rawName?.trim();
  return raw || null;
}

function createLocaleTranslator(locale?: ResolvedLanguage) {
  return (
    key: Parameters<typeof translateForLocale>[0],
    params?: Record<string, string | number>,
  ) => translateForLocale(key, params, locale);
}

/** Parse a single service config object into a form draft */
function parseServiceEntryObject(
  rawName: string | null,
  obj: Record<string, unknown>,
  locale?: ResolvedLanguage,
): ParsedServiceCandidate {
  const tr = createLocaleTranslator(locale);
  const strField = (val: unknown, field: string) => parseOptionalTrimmedString(val, field, locale);
  const arrField = (val: unknown, field: string) => parseStringArray(val, field, locale);
  const intField = (val: unknown, field: string, min: 0 | 1) =>
    parseOptionalInt(val, field, min, locale);
  const suggested = rawName ? suggestUpstreamSlug(rawName) || null : null;
  const fail = (fieldError: string): ParsedServiceCandidate => ({
    rawName,
    suggestedName: suggested,
    draft: createEmptyDraft(),
    fieldError,
  });

  const nestedTransport = isPlainObject(obj.transport) ? obj.transport : null;
  const rawType =
    typeof nestedTransport?.type === 'string'
      ? nestedTransport.type.trim().toLowerCase()
      : typeof obj.transport === 'string'
        ? obj.transport.trim().toLowerCase()
        : typeof obj.type === 'string'
          ? obj.type.trim().toLowerCase()
          : '';

  const rawCommand = typeof obj.command === 'string' ? obj.command.trim() : '';
  const rawUrlVal = obj.url ?? obj.serverUrl ?? obj.httpUrl ?? nestedTransport?.url;
  const rawUrl = typeof rawUrlVal === 'string' ? rawUrlVal.trim() : '';

  let transport: TransportKind = 'stdio';
  if (rawType) {
    if (rawType === 'stdio') {
      transport = 'stdio';
    } else if (
      rawType === 'http' ||
      rawType === 'remote' ||
      rawType === 'streamable-http' ||
      rawType === 'streamable_http' ||
      rawType === 'streamablehttp'
    ) {
      transport = 'http';
    } else if (rawType === 'sse') {
      transport = 'sse';
    } else {
      return fail(tr('upstreamsForm.json.unsupportedTransport', { type: rawType }));
    }
  } else if (rawCommand && !rawUrl) {
    transport = 'stdio';
  } else if (rawUrl && !rawCommand) {
    transport = rawUrl.replace(/\/+$/, '').toLowerCase().endsWith('/sse') ? 'sse' : 'http';
  } else if (rawCommand && rawUrl) {
    return fail(tr('upstreamsForm.json.bothCommandAndUrl'));
  } else {
    return fail(tr('upstreamsForm.json.missingEndpoint'));
  }

  if (obj.command !== undefined && typeof obj.command !== 'string') {
    return fail(tr('upstreamsForm.json.fieldMustBeString', { field: 'command' }));
  }
  if (rawUrlVal !== undefined && typeof rawUrlVal !== 'string') {
    return fail(tr('upstreamsForm.json.fieldMustBeString', { field: 'url' }));
  }

  const argsParsed = parseStringArray(obj.args, 'args', locale);
  if (argsParsed.error) return fail(argsParsed.error);

  const envParsed = parseStringMap(obj.env, 'env', locale);
  if (envParsed.error) return fail(envParsed.error);

  const headersSource =
    obj.headers ?? obj.httpHeaders ?? obj.http_headers ?? nestedTransport?.headers;
  const headersParsed = parseStringMap(headersSource, 'headers', locale);
  if (headersParsed.error) return fail(headersParsed.error);

  if (obj.cwd !== undefined && typeof obj.cwd !== 'string') {
    return fail(tr('upstreamsForm.json.fieldMustBeString', { field: 'cwd' }));
  }

  let share = '__default__';
  if (typeof obj.share === 'string' && obj.share.trim()) {
    const s = obj.share.trim().toLowerCase();
    if (s === 'session' || s === 'project' || s === 'global') {
      share = s;
    } else if (s !== 'auto' && s !== '__default__') {
      return fail(tr('upstreamsForm.json.invalidShare', { value: obj.share }));
    }
  }

  let startupTimeoutSec = '3000';
  if (obj.startupTimeoutSec !== undefined && obj.startupTimeoutSec !== null) {
    const sec = Number(obj.startupTimeoutSec);
    if (!Number.isFinite(sec) || sec <= 0) {
      return fail(tr('upstreamsForm.json.timeoutMustBePositive'));
    }
    startupTimeoutSec = String(Math.max(1, Math.round(sec)));
  } else if (obj.timeout !== undefined && obj.timeout !== null) {
    const ms = Number(obj.timeout);
    if (!Number.isFinite(ms) || ms <= 0) {
      return fail(tr('upstreamsForm.json.timeoutMustBePositive'));
    }
    startupTimeoutSec = String(Math.max(1, Math.round(ms / 1000)));
  }

  const enabled = !(obj.disabled === true || obj.enabled === false || obj.enable === false);

  let allowCsv = '';
  let denyCsv = '';
  if (obj.tools !== undefined) {
    if (!isPlainObject(obj.tools)) {
      return fail(tr('upstreamsForm.json.toolsMustBeObject'));
    }
    const allowParsed = parseStringArray(obj.tools.allow, 'tools.allow', locale);
    if (allowParsed.error) return fail(allowParsed.error);
    const denyParsed = parseStringArray(obj.tools.deny, 'tools.deny', locale);
    if (denyParsed.error) return fail(denyParsed.error);
    allowCsv = (allowParsed.list || []).join(', ');
    denyCsv = (denyParsed.list || []).join(', ');
  }

  let agentsOnly: string[] = [];
  if (obj.agents !== undefined && obj.agents !== null) {
    if (!isPlainObject(obj.agents)) {
      return fail(tr('upstreamsForm.json.agentsMustBeObject'));
    }
    const onlyParsed = parseStringArray(obj.agents.only, 'agents.only', locale);
    if (onlyParsed.error) return fail(onlyParsed.error);
    agentsOnly = normalizeVisibilityClientList(onlyParsed.list);
  }

  const iconErr = validateUpstreamIconSlug(obj.icon, locale);
  if (iconErr) return fail(iconErr);

  const explicitTitle = typeof obj.title === 'string' ? obj.title.trim() : '';
  const cleanRawName = rawName ? rawName.trim() : '';
  const fallbackTitle =
    !explicitTitle && cleanRawName && cleanRawName !== (suggested || '') ? cleanRawName : '';

  const sleepPolicyParsed = parseOptionalEnum<SleepPolicy>(
    obj.sleepPolicy,
    'sleepPolicy',
    ['on_demand', 'always_on', 'manual'],
    tr('upstreamsForm.json.sleepPolicyHint'),
    locale,
  );
  if (sleepPolicyParsed.error) return fail(sleepPolicyParsed.error);
  const sleepPolicy = sleepPolicyParsed.value;

  const idleSleepParsed = intField(obj.idleSleepSec, 'idleSleepSec', 0);
  if (idleSleepParsed.error) return fail(idleSleepParsed.error);
  const idleSleepSec = idleSleepParsed.value;

  let managed: ManagedUpstreamConfig | undefined;
  if (obj.managed !== undefined && obj.managed !== null) {
    if (!isPlainObject(obj.managed)) {
      return fail(tr('upstreamsForm.json.fieldMustBeObject', { field: 'managed' }));
    }
    const m = obj.managed;
    if (m.enabled !== undefined && typeof m.enabled !== 'boolean') {
      return fail(tr('upstreamsForm.json.fieldMustBeBoolean', { field: 'managed.enabled' }));
    }
    const runtimeParsed = parseOptionalEnum<ManagedRuntimeKind>(
      m.runtime,
      'managed.runtime',
      ['binary', 'python', 'node', 'docker'],
      tr('upstreamsForm.json.managedRuntimeHint'),
      locale,
    );
    if (runtimeParsed.error) return fail(runtimeParsed.error);
    const runtime: ManagedRuntimeKind = runtimeParsed.value ?? 'binary';

    const mCommand = strField(m.command, 'managed.command');
    if (mCommand.error) return fail(mCommand.error);
    const mCwd = strField(m.cwd, 'managed.cwd');
    if (mCwd.error) return fail(mCwd.error);
    const mReadyUrl = strField(m.readyUrl, 'managed.readyUrl');
    if (mReadyUrl.error) return fail(mReadyUrl.error);

    const mArgsParsed = arrField(m.args, 'managed.args');
    if (mArgsParsed.error) return fail(mArgsParsed.error);
    const mEnvParsed = parseStringMap(m.env, 'managed.env', locale);
    if (mEnvParsed.error) return fail(mEnvParsed.error);

    const startTimeoutParsed = intField(m.startTimeoutSec, 'managed.startTimeoutSec', 1);
    if (startTimeoutParsed.error) return fail(startTimeoutParsed.error);
    const stopGraceParsed = intField(m.stopGraceSec, 'managed.stopGraceSec', 1);
    if (stopGraceParsed.error) return fail(stopGraceParsed.error);
    const autoRestartParsed = parseOptionalBoolean(m.autoRestart, 'managed.autoRestart', locale);
    if (autoRestartParsed.error) return fail(autoRestartParsed.error);
    const maxRestartsParsed = intField(m.maxRestarts, 'managed.maxRestarts', 0);
    if (maxRestartsParsed.error) return fail(maxRestartsParsed.error);

    let docker: ManagedUpstreamConfig['docker'];
    if (m.docker !== undefined && m.docker !== null) {
      if (!isPlainObject(m.docker)) {
        return fail(tr('upstreamsForm.json.fieldMustBeObject', { field: 'managed.docker' }));
      }
      const dm = m.docker;
      const dModeParsed = parseOptionalEnum<DockerManagedMode>(
        dm.mode,
        'managed.docker.mode',
        ['managed', 'attach', 'compose'],
        tr('upstreamsForm.json.dockerModeHint'),
        locale,
      );
      if (dModeParsed.error) return fail(dModeParsed.error);
      const dContainer = strField(dm.containerName, 'managed.docker.containerName');
      if (dContainer.error) return fail(dContainer.error);
      const dImage = strField(dm.image, 'managed.docker.image');
      if (dImage.error) return fail(dImage.error);
      const dNetwork = strField(dm.networkMode, 'managed.docker.networkMode');
      if (dNetwork.error) return fail(dNetwork.error);
      const dPortsParsed = arrField(dm.ports, 'managed.docker.ports');
      if (dPortsParsed.error) return fail(dPortsParsed.error);
      const dVolumesParsed = arrField(dm.volumes, 'managed.docker.volumes');
      if (dVolumesParsed.error) return fail(dVolumesParsed.error);
      const dExtraArgsParsed = arrField(dm.extraArgs, 'managed.docker.extraArgs');
      if (dExtraArgsParsed.error) return fail(dExtraArgsParsed.error);
      const dComposeFiles = arrField(dm.composeFiles, 'managed.docker.composeFiles');
      if (dComposeFiles.error) return fail(dComposeFiles.error);
      const dComposeProject = strField(dm.composeProject, 'managed.docker.composeProject');
      if (dComposeProject.error) return fail(dComposeProject.error);
      const dComposeEnvFile = strField(dm.composeEnvFile, 'managed.docker.composeEnvFile');
      if (dComposeEnvFile.error) return fail(dComposeEnvFile.error);
      const dComposeServices = arrField(dm.composeServices, 'managed.docker.composeServices');
      if (dComposeServices.error) return fail(dComposeServices.error);

      docker = {
        mode: dModeParsed.value ?? 'managed',
        ...(dContainer.value ? { containerName: dContainer.value } : {}),
        ...(dImage.value ? { image: dImage.value } : {}),
        ...(dNetwork.value ? { networkMode: dNetwork.value } : {}),
        ...(dPortsParsed.list?.length ? { ports: dPortsParsed.list } : {}),
        ...(dVolumesParsed.list?.length ? { volumes: dVolumesParsed.list } : {}),
        ...(dExtraArgsParsed.list?.length ? { extraArgs: dExtraArgsParsed.list } : {}),
        ...(dComposeFiles.list?.length ? { composeFiles: dComposeFiles.list } : {}),
        ...(dComposeProject.value ? { composeProject: dComposeProject.value } : {}),
        ...(dComposeEnvFile.value ? { composeEnvFile: dComposeEnvFile.value } : {}),
        ...(dComposeServices.list?.length ? { composeServices: dComposeServices.list } : {}),
      };
    }

    managed = {
      enabled: Boolean(m.enabled),
      runtime,
      ...(mCommand.value ? { command: mCommand.value } : {}),
      args: mArgsParsed.list || [],
      ...(mCwd.value ? { cwd: mCwd.value } : {}),
      env: mEnvParsed.map || {},
      ...(docker ? { docker } : {}),
      ...(mReadyUrl.value ? { readyUrl: mReadyUrl.value } : {}),
      ...(startTimeoutParsed.value !== undefined
        ? { startTimeoutSec: startTimeoutParsed.value }
        : {}),
      ...(stopGraceParsed.value !== undefined ? { stopGraceSec: stopGraceParsed.value } : {}),
      ...(autoRestartParsed.value !== undefined ? { autoRestart: autoRestartParsed.value } : {}),
      ...(maxRestartsParsed.value !== undefined ? { maxRestarts: maxRestartsParsed.value } : {}),
    };
  }

  const draft: UpstreamFormDraft = {
    title: explicitTitle || fallbackTitle,
    description: typeof obj.description === 'string' ? obj.description.trim() : '',
    icon: normalizeUpstreamIconValue(typeof obj.icon === 'string' ? obj.icon : undefined) ?? '',
    transport,
    share,
    startupTimeoutSec,
    enabled,
    command: transport === 'stdio' ? rawCommand : 'npx',
    cwd: typeof obj.cwd === 'string' ? obj.cwd.trim() : '',
    argsText: (argsParsed.list || []).join('\n'),
    envText: kvToLines(envParsed.map, '='),
    url: transport !== 'stdio' ? rawUrl : '',
    headersText: kvToLines(headersParsed.map, ': '),
    allowCsv,
    denyCsv,
    agentsOnly,
    ...(sleepPolicy ? { sleepPolicy } : {}),
    ...(idleSleepSec !== undefined ? { idleSleepSec } : {}),
    ...(managed ? { managed } : {}),
  };

  let fieldError: string | null = null;
  if (transport === 'stdio' && !rawCommand) {
    fieldError = tr('upstreamsForm.json.stdioNeedsCommand');
  } else if (transport !== 'stdio') {
    if (!rawUrl) {
      fieldError = tr('upstreamsForm.json.remoteNeedsUrl', { transport: transport.toUpperCase() });
    } else if (
      !rawUrl.startsWith('http://') &&
      !rawUrl.startsWith('https://') &&
      !rawUrl.startsWith('${')
    ) {
      fieldError = tr('upstreamsForm.json.urlSchemeError');
    }
  }

  return {
    rawName,
    suggestedName: suggested,
    draft,
    fieldError,
  };
}

/** Create an empty form draft */
function createEmptyDraft(): UpstreamFormDraft {
  return {
    title: '',
    description: '',
    icon: '',
    transport: 'stdio',
    share: '__default__',
    startupTimeoutSec: '3000',
    enabled: true,
    command: '',
    cwd: '',
    argsText: '',
    envText: '',
    url: '',
    headersText: '',
    allowCsv: '',
    denyCsv: '',
    agentsOnly: [],
  };
}

/** Parse single-service JSON and detect multi-service bundles */
export function parseSingleUpstreamJson(
  raw: string,
  selectedCandidate?: string | null,
  locale?: ResolvedLanguage,
): ParsedUpstreamJsonResult {
  const tr = createLocaleTranslator(locale);
  const cleaned = stripJsonCommentsAndTrailingCommas(raw).trim();
  if (!cleaned) return { kind: 'empty' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : tr('upstreamsForm.json.invalidFormat');
    return { kind: 'error', error: tr('upstreams.playground.jsonSyntaxError', { message: msg }) };
  }

  if (!isPlainObject(parsed)) {
    return { kind: 'error', error: tr('upstreamsForm.json.rootMustBeObject') };
  }

  const wrapper = detectWrapperTable(parsed);
  const wrapperLabel = wrapper?.kind ?? 'mcpServers';
  const wrapperTable = wrapper?.table;

  if (wrapperTable !== undefined) {
    if (!isPlainObject(wrapperTable)) {
      return {
        kind: 'error',
        error: tr('upstreamsForm.json.wrapperMustBeObject', { wrapper: wrapperLabel }),
      };
    }
    const keys = Object.keys(wrapperTable).filter((k) => k.trim().length > 0);
    if (keys.length === 0) {
      return {
        kind: 'error',
        error: tr('upstreamsForm.json.wrapperEmpty', { wrapper: wrapperLabel }),
      };
    }
    if (keys.length > 1) {
      const hitKey =
        selectedCandidate && keys.includes(selectedCandidate) ? selectedCandidate : null;
      let selected: ParsedServiceCandidate | null = null;
      if (hitKey) {
        const entryVal = wrapperTable[hitKey];
        selected = isPlainObject(entryVal)
          ? parseServiceEntryObject(hitKey, entryVal, locale)
          : {
              rawName: hitKey,
              suggestedName: suggestUpstreamSlug(hitKey) || null,
              draft: createEmptyDraft(),
              fieldError: tr('upstreamsForm.json.entryMustBeObject', { key: hitKey }),
            };
      }
      return { kind: 'multi', candidates: keys, selected };
    }
    const singleKey = keys[0];
    const singleVal = wrapperTable[singleKey];
    if (!isPlainObject(singleVal)) {
      return {
        kind: 'error',
        error: tr('upstreamsForm.json.entryMustBeObject', { key: singleKey }),
      };
    }
    return { kind: 'single', item: parseServiceEntryObject(singleKey, singleVal, locale) };
  }

  if (looksLikeBareServiceObject(parsed)) {
    const bareName =
      typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : null;
    return { kind: 'single', item: parseServiceEntryObject(bareName, parsed, locale) };
  }

  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  if (topKeys.length === 0) {
    return { kind: 'error', error: tr('upstreamsForm.json.emptyObject') };
  }
  const allValuesAreObjects = topKeys.every((k) => isPlainObject(parsed[k]));
  if (!allValuesAreObjects) {
    return { kind: 'error', error: tr('upstreamsForm.json.missingEndpointAlt') };
  }

  if (topKeys.length > 1) {
    const hitKey =
      selectedCandidate && topKeys.includes(selectedCandidate) ? selectedCandidate : null;
    const selected = hitKey
      ? parseServiceEntryObject(hitKey, parsed[hitKey] as Record<string, unknown>, locale)
      : null;
    return { kind: 'multi', candidates: topKeys, selected };
  }

  const onlyKey = topKeys[0];
  return {
    kind: 'single',
    item: parseServiceEntryObject(onlyKey, parsed[onlyKey] as Record<string, unknown>, locale),
  };
}

/** Synchronize a single service name inside JSON text */
export function syncServiceNameInJson(rawJson: string, nextName: string): string {
  const cleanName = nextName.trim();
  if (!cleanName) {
    return rawJson;
  }

  const cleaned = stripJsonCommentsAndTrailingCommas(rawJson).trim();
  if (!cleaned) {
    return rawJson;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rawJson;
  }

  if (!isPlainObject(parsed)) {
    return rawJson;
  }

  const wrapper = detectWrapperTable(parsed);
  if (wrapper) {
    if (!isPlainObject(wrapper.table)) {
      return rawJson;
    }
    const keys = Object.keys(wrapper.table).filter((k) => k.trim().length > 0);
    if (keys.length !== 1) {
      return rawJson;
    }
    const singleKey = keys[0];
    if (!isPlainObject(wrapper.table[singleKey]) || singleKey === cleanName) {
      return rawJson;
    }
    const nextTable = replaceObjectKey(wrapper.table, singleKey, cleanName);
    let updated: Record<string, unknown>;
    if (wrapper.kind === 'mcp.servers' && isPlainObject(parsed.mcp)) {
      updated = { ...parsed, mcp: { ...parsed.mcp, servers: nextTable } };
    } else {
      updated = { ...parsed, [wrapper.kind]: nextTable };
    }
    return JSON.stringify(updated, null, 2);
  }

  if (looksLikeBareServiceObject(parsed)) {
    if (typeof parsed.name === 'string' && parsed.name.trim() === cleanName) {
      return rawJson;
    }
    const updated: Record<string, unknown> =
      'name' in parsed ? { ...parsed, name: cleanName } : { name: cleanName, ...parsed };
    return JSON.stringify(updated, null, 2);
  }

  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  if (topKeys.length === 1 && isPlainObject(parsed[topKeys[0]])) {
    const onlyKey = topKeys[0];
    if (onlyKey === cleanName) {
      return rawJson;
    }
    return JSON.stringify(replaceObjectKey(parsed, onlyKey, cleanName), null, 2);
  }

  return rawJson;
}

/** Update the icon field on a single service object */
function applyServiceIconField(
  entry: Record<string, unknown>,
  cleanIcon: string | undefined,
): { next: Record<string, unknown>; changed: boolean } {
  if (!cleanIcon) {
    if (!('icon' in entry)) {
      return { next: entry, changed: false };
    }
    const { icon: _removed, ...rest } = entry;
    return { next: rest, changed: true };
  }

  if (typeof entry.icon === 'string' && entry.icon === cleanIcon) {
    return { next: entry, changed: false };
  }

  if ('icon' in entry) {
    return { next: { ...entry, icon: cleanIcon }, changed: true };
  }

  if ('name' in entry) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      out[k] = v;
      if (k === 'name') {
        out.icon = cleanIcon;
      }
    }
    return { next: out, changed: true };
  }

  return { next: { icon: cleanIcon, ...entry }, changed: true };
}

/** Synchronize a single service icon inside JSON text */
export function syncServiceIconInJson(
  rawJson: string,
  nextIcon?: string | null,
  selectedCandidate?: string | null,
): string {
  const cleaned = stripJsonCommentsAndTrailingCommas(rawJson).trim();
  if (!cleaned) {
    return rawJson;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return rawJson;
  }

  if (!isPlainObject(parsed)) {
    return rawJson;
  }

  const cleanIcon = normalizeUpstreamIconValue(nextIcon);

  const wrapper = detectWrapperTable(parsed);
  if (wrapper) {
    if (!isPlainObject(wrapper.table)) {
      return rawJson;
    }
    const keys = Object.keys(wrapper.table).filter((k) => k.trim().length > 0);
    const targetKey =
      keys.length === 1
        ? keys[0]
        : selectedCandidate && keys.includes(selectedCandidate)
          ? selectedCandidate
          : null;
    if (!targetKey) {
      return rawJson;
    }
    const entry = wrapper.table[targetKey];
    if (!isPlainObject(entry)) {
      return rawJson;
    }
    const { next: nextEntry, changed } = applyServiceIconField(entry, cleanIcon);
    if (!changed) {
      return rawJson;
    }
    const nextTable: Record<string, unknown> = {
      ...wrapper.table,
      [targetKey]: nextEntry,
    };
    let updated: Record<string, unknown>;
    if (wrapper.kind === 'mcp.servers' && isPlainObject(parsed.mcp)) {
      updated = { ...parsed, mcp: { ...parsed.mcp, servers: nextTable } };
    } else {
      updated = { ...parsed, [wrapper.kind]: nextTable };
    }
    return JSON.stringify(updated, null, 2);
  }

  if (looksLikeBareServiceObject(parsed)) {
    const { next: updated, changed } = applyServiceIconField(parsed, cleanIcon);
    if (!changed) {
      return rawJson;
    }
    return JSON.stringify(updated, null, 2);
  }

  const topKeys = Object.keys(parsed).filter((k) => k.trim().length > 0);
  const targetKey =
    topKeys.length === 1
      ? topKeys[0]
      : selectedCandidate && topKeys.includes(selectedCandidate)
        ? selectedCandidate
        : null;
  if (targetKey && isPlainObject(parsed[targetKey])) {
    const { next: nextEntry, changed } = applyServiceIconField(
      parsed[targetKey] as Record<string, unknown>,
      cleanIcon,
    );
    if (!changed) {
      return rawJson;
    }
    return JSON.stringify({ ...parsed, [targetKey]: nextEntry }, null, 2);
  }

  return rawJson;
}

/** Parse and format pasted upstream JSON */
export function formatUpstreamJsonOnPaste(
  raw: string,
  options?: FormatUpstreamJsonOnPasteOptions,
): FormattedUpstreamJsonPasteResult {
  const selectedCandidate = options?.selectedCandidate;
  const initialParsed = parseSingleUpstreamJson(raw, selectedCandidate);
  if (
    initialParsed.kind === 'empty' ||
    initialParsed.kind === 'error' ||
    (initialParsed.kind === 'single' && initialParsed.item.fieldError)
  ) {
    return {
      text: raw,
      formatted: false,
      parsed: initialParsed,
      resolvedName: null,
    };
  }

  const cleaned = stripJsonCommentsAndTrailingCommas(raw).trim();
  let nextText = JSON.stringify(JSON.parse(cleaned), null, 2);
  let nextParsed: ParsedUpstreamJsonResult = initialParsed;
  let resolvedName: string | null = null;

  if (initialParsed.kind === 'single') {
    const override = options?.overrideName?.trim() || '';
    if (override) {
      nextText = syncServiceNameInJson(nextText, override);
      nextParsed = parseSingleUpstreamJson(nextText, selectedCandidate);
      resolvedName = override;
    } else {
      resolvedName = resolveCandidateServiceName(initialParsed.item);
    }
  }

  return {
    text: nextText,
    formatted: true,
    parsed: nextParsed,
    resolvedName,
  };
}

/** Serialize an upstream config into single-service JSON */
export function serializeUpstreamToJson(name: string, def: UpstreamDef): string {
  const serverKey = name.trim() || 'example-server';
  const entry: Record<string, unknown> = {};

  if (def.title?.trim()) {
    entry.title = def.title.trim();
  }
  if (def.description?.trim()) {
    entry.description = def.description.trim();
  }
  const normalizedIcon = normalizeUpstreamIconValue(def.icon);
  if (normalizedIcon) {
    entry.icon = normalizedIcon;
  }

  if (def.transport === 'stdio') {
    entry.command = def.command || '';
    entry.args = def.args || [];
    if (def.env && Object.keys(def.env).length > 0) {
      entry.env = def.env;
    }
    if (def.cwd?.trim()) {
      entry.cwd = def.cwd.trim();
    }
    if (def.share) {
      entry.share = def.share;
    }
  } else {
    entry.type = def.transport;
    entry.url = def.url || '';
    if (def.headers && Object.keys(def.headers).length > 0) {
      entry.headers = def.headers;
    }
  }

  if (def.startupTimeoutSec && def.startupTimeoutSec !== 3000) {
    entry.startupTimeoutSec = def.startupTimeoutSec;
  }
  if (def.enabled === false) {
    entry.enabled = false;
  }
  const allow = def.tools?.allow || [];
  const deny = def.tools?.deny || [];
  if (allow.length > 0 || deny.length > 0) {
    entry.tools = {
      ...(allow.length > 0 ? { allow } : {}),
      ...(deny.length > 0 ? { deny } : {}),
    };
  }

  const only = normalizeVisibilityClientList(def.agents?.only);
  if (only.length > 0) {
    entry.agents = { only };
  }
  if (def.sleepPolicy && def.sleepPolicy !== 'on_demand') {
    entry.sleepPolicy = def.sleepPolicy;
  }
  if (def.idleSleepSec !== undefined && def.idleSleepSec !== 600) {
    entry.idleSleepSec = def.idleSleepSec;
  }
  if (def.transport !== 'stdio' && def.managed?.enabled) {
    entry.managed = def.managed;
  }

  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: entry,
      },
    },
    null,
    2,
  );
}
