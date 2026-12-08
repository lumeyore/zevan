import type { CallUpstreamToolResult, PlaygroundContentBlock, ResolvedLanguage } from '@/lib/api';
import { translateForLocale } from '@/lib/locale-store';

export interface ParsedSchemaParam {
  name: string;
  typeLabel: string;
  required: boolean;
  defaultText?: string;
  enumText?: string;
  description?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveSchemaTypeLabel(prop: Record<string, unknown>): string {
  if (typeof prop.type === 'string') {
    if (prop.type === 'array' && isPlainRecord(prop.items)) {
      const itemType = resolveSchemaTypeLabel(prop.items);
      return itemType && itemType !== 'any' ? `array<${itemType}>` : 'array';
    }
    return prop.type;
  }
  if (Array.isArray(prop.type)) {
    const parts = prop.type.filter((item): item is string => typeof item === 'string');
    if (parts.length > 0) return parts.join(' | ');
  }
  const unionCandidates = Array.isArray(prop.anyOf)
    ? prop.anyOf
    : Array.isArray(prop.oneOf)
      ? prop.oneOf
      : null;
  if (unionCandidates) {
    const labels = unionCandidates
      .filter(isPlainRecord)
      .map((item) => resolveSchemaTypeLabel(item))
      .filter((label) => label && label !== 'any');
    if (labels.length > 0) {
      return Array.from(new Set(labels)).join(' | ');
    }
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return 'enum';
  }
  return 'any';
}

/** Parse MCP tool JSON Schema properties and required fields with required params first */
export function parseToolSchemaParams(
  inputSchema?: Record<string, unknown> | null,
): ParsedSchemaParam[] {
  if (!isPlainRecord(inputSchema) || !isPlainRecord(inputSchema.properties)) {
    return [];
  }

  const requiredSet = new Set<string>(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const params: ParsedSchemaParam[] = [];
  for (const [name, rawProp] of Object.entries(inputSchema.properties)) {
    const prop = isPlainRecord(rawProp) ? rawProp : {};
    const defaultText =
      'default' in prop && prop.default !== undefined ? JSON.stringify(prop.default) : undefined;

    let enumText: string | undefined;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      enumText = prop.enum.map((item) => JSON.stringify(item)).join(' / ');
    } else if ('const' in prop && prop.const !== undefined) {
      enumText = JSON.stringify(prop.const);
    }

    const description =
      typeof prop.description === 'string' && prop.description.trim()
        ? prop.description.trim()
        : undefined;

    params.push({
      name,
      typeLabel: resolveSchemaTypeLabel(prop),
      required: requiredSet.has(name),
      defaultText,
      enumText,
      description,
    });
  }

  return params.sort((a, b) => Number(b.required) - Number(a.required));
}

function buildPlaceholderValue(schema: Record<string, unknown>, depth = 0): unknown {
  if ('default' in schema && schema.default !== undefined) {
    return schema.default;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  if ('const' in schema && schema.const !== undefined) {
    return schema.const;
  }

  let primaryType: string | undefined;
  if (typeof schema.type === 'string') {
    primaryType = schema.type;
  } else if (Array.isArray(schema.type)) {
    primaryType = schema.type.find(
      (item): item is string => typeof item === 'string' && item !== 'null',
    );
  } else {
    const unionCandidates = Array.isArray(schema.anyOf)
      ? schema.anyOf
      : Array.isArray(schema.oneOf)
        ? schema.oneOf
        : null;
    const firstNonNull = unionCandidates?.find(
      (item) => isPlainRecord(item) && item.type !== 'null',
    );
    if (isPlainRecord(firstNonNull)) {
      return buildPlaceholderValue(firstNonNull, depth + 1);
    }
  }

  switch (primaryType) {
    case 'string':
      return '';
    case 'integer':
    case 'number':
      return 0;
    case 'boolean':
      return false;
    case 'array':
      return [];
    case 'object':
      return depth < 2 ? buildObjectFromRequiredFields(schema, depth + 1) : {};
    default:
      return '';
  }
}

function buildObjectFromRequiredFields(
  schema: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  const requiredNames = Array.isArray(schema.required)
    ? schema.required.filter((item): item is string => typeof item === 'string')
    : [];
  if (requiredNames.length === 0) {
    return {};
  }
  const properties = isPlainRecord(schema.properties) ? schema.properties : {};
  const out: Record<string, unknown> = {};
  for (const fieldName of requiredNames) {
    const fieldSchema = properties[fieldName];
    out[fieldName] = isPlainRecord(fieldSchema) ? buildPlaceholderValue(fieldSchema, depth) : '';
  }
  return out;
}

/** Generate initial arguments JSON template from input schema */
export function buildInitialArgsJson(inputSchema?: Record<string, unknown> | null): string {
  if (!isPlainRecord(inputSchema)) {
    return '{}';
  }
  const obj = buildObjectFromRequiredFields(inputSchema, 0);
  return Object.keys(obj).length === 0 ? '{}' : JSON.stringify(obj, null, 2);
}

export type ArgsJsonValidationResult =
  | { valid: true; value: Record<string, unknown> }
  | { valid: false; error: string };

/** Validate playground arguments JSON string */
export function validateArgsJson(raw: string, locale?: ResolvedLanguage): ArgsJsonValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return {
      valid: false,
      error: translateForLocale('upstreams.playground.jsonRequired', undefined, locale),
    };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed)) {
      return {
        valid: false,
        error: translateForLocale('upstreams.playground.jsonMustBeObject', undefined, locale),
      };
    }
    return { valid: true, value: parsed };
  } catch (err) {
    const msg =
      err instanceof Error
        ? err.message
        : translateForLocale('upstreams.playground.syntaxError', undefined, locale);
    return {
      valid: false,
      error: translateForLocale('upstreams.playground.jsonSyntaxError', { message: msg }, locale),
    };
  }
}

function tryPrettyJsonText(rawText: string): { text: string; parsed?: unknown } {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return { text: rawText };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return { text: JSON.stringify(parsed, null, 2), parsed };
  } catch {
    return { text: rawText };
  }
}

function formatContentBlock(block: PlaygroundContentBlock, locale?: ResolvedLanguage): string {
  if (block.type === 'text' && typeof block.text === 'string') {
    return tryPrettyJsonText(block.text).text;
  }
  if (block.type === 'image') {
    const mime = block.mimeType || 'image';
    const length = typeof block.data === 'string' ? block.data.length : 0;
    return translateForLocale('upstreams.playground.blockImage', { mime, length }, locale);
  }
  if (block.type === 'audio') {
    const mime = block.mimeType || 'audio';
    const length = typeof block.data === 'string' ? block.data.length : 0;
    return translateForLocale('upstreams.playground.blockAudio', { mime, length }, locale);
  }
  if (block.type === 'resource' && isPlainRecord(block.resource)) {
    const uri = typeof block.resource.uri === 'string' ? block.resource.uri : '';
    if (typeof block.resource.text === 'string') {
      return uri
        ? `${translateForLocale('upstreams.playground.blockResource', { uri }, locale)}\n${block.resource.text}`
        : block.resource.text;
    }
    return JSON.stringify(block.resource, null, 2);
  }
  if (block.type === 'resource_link') {
    const label = [block.name, block.uri].filter(Boolean).join(' · ');
    return label
      ? translateForLocale('upstreams.playground.blockResourceLink', { label }, locale)
      : JSON.stringify(block, null, 2);
  }
  return JSON.stringify(block, null, 2);
}

/** Format tool playground response payload for display */
export function formatPlaygroundOutput(
  result: CallUpstreamToolResult,
  locale?: ResolvedLanguage,
): string {
  if (!result.ok && !result.isError) {
    return result.error || translateForLocale('upstreams.playground.callFailed', undefined, locale);
  }

  const blocks = Array.isArray(result.content) ? result.content : [];
  const hasStructured = result.structuredContent !== undefined && result.structuredContent !== null;

  let skipDuplicateTextBlock = false;
  if (
    hasStructured &&
    blocks.length === 1 &&
    blocks[0]?.type === 'text' &&
    typeof blocks[0].text === 'string'
  ) {
    const maybeParsed = tryPrettyJsonText(blocks[0].text);
    if (
      maybeParsed.parsed !== undefined &&
      JSON.stringify(maybeParsed.parsed) === JSON.stringify(result.structuredContent)
    ) {
      skipDuplicateTextBlock = true;
    }
  }

  const sections: string[] = [];
  if (!skipDuplicateTextBlock && blocks.length > 0) {
    sections.push(blocks.map((block) => formatContentBlock(block, locale)).join('\n\n'));
  }
  if (hasStructured) {
    const structuredText = JSON.stringify(result.structuredContent, null, 2);
    if (sections.length > 0) {
      sections.push(`structuredContent:\n${structuredText}`);
    } else {
      sections.push(structuredText);
    }
  }

  if (sections.length > 0) {
    return sections.join('\n\n');
  }
  if (result.error) {
    return result.error;
  }
  return translateForLocale('upstreams.playground.emptyOutput', undefined, locale);
}
