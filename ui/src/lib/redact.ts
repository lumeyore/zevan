import type { TransportKind, UpstreamDef } from '@/lib/api';
import { formatUpstreamEndpoint } from '@/lib/format';
import { serializeUpstreamToJson } from '@/lib/upstream-json';

export const REDACTED_MASK = '••••••••';
export const REDACTED_PLACEHOLDER = '<REDACTED>';

export type SecretMaskMode = 'full' | 'partial';

type SecretMasker = (secret: string) => string;

const SECRET_KEYWORDS = [
  'token',
  'key',
  'secret',
  'password',
  'passwd',
  'auth',
  'signature',
  'credential',
  'bearer',
  'cookie',
] as const;

const SECRET_SEGMENTS = new Set(['sig', 'pwd', 'pat', 'jwt']);
const AUTH_SCHEMES = ['bearer ', 'basic ', 'token ', 'digest '] as const;
const VALID_URI_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]+$/;
const VALID_HEADER_NAME_RE = /^[A-Za-z0-9_-]+$/;
const VALID_DSN_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const AUTH_SCHEME_VALUE_RE = /^(Bearer|Basic|Token|Digest)(\s+)(.+)$/is;

const KNOWN_SECRET_PREFIXES: ReadonlyArray<readonly [string, number]> = [
  ['zv_adm_', 4],
  ['zv_ent_', 4],
  ['github_pat_', 8],
  ['ghp_', 8],
  ['gho_', 8],
  ['ghu_', 8],
  ['ghs_', 8],
  ['ghr_', 8],
  ['sk-', 8],
  ['rk-', 8],
  ['xoxb-', 8],
  ['xoxp-', 8],
  ['xoxa-', 8],
  ['xoxr-', 8],
  ['xoxs-', 8],
];

const SENSITIVE_PAYLOAD_EXACT_OR_SUB = [
  'api_key',
  'apikey',
  'password',
  'passwd',
  'secret',
  'authorization',
  'cookie',
  'credential',
  'private_key',
] as const;

const SENSITIVE_PAYLOAD_SEGMENTS = new Set(['pwd', 'pat', 'jwt']);

const TEXT_TOKEN_DELIMITERS = new Set([
  '"',
  "'",
  '`',
  '<',
  '>',
  '(',
  ')',
  '[',
  ']',
  '{',
  '}',
  '，',
  '。',
  '；',
  '：',
  '）',
  '（',
  '】',
  '【',
  '》',
  '《',
  '”',
  '“',
  '’',
  '‘',
]);

const CREDENTIAL_STOP_CHARS = new Set(['"', "'", '`', ',', ';', ')', ']', '}', '>', '<']);

/** 按首个分隔符拆分字符串 */
function splitOnce(raw: string, sep: string): [string, string] | null {
  const idx = raw.indexOf(sep);
  if (idx === -1) return null;
  return [raw.slice(0, idx), raw.slice(idx + sep.length)];
}

/** 按最后一个分隔符拆分字符串 */
function rsplitOnce(raw: string, sep: string): [string, string] | null {
  const idx = raw.lastIndexOf(sep);
  if (idx === -1) return null;
  return [raw.slice(0, idx), raw.slice(idx + sep.length)];
}

/** 判断字符是否为 ASCII 字母或数字 */
function isAsciiAlnum(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** 判断字符是否为 ASCII 字母 */
function isAsciiAlpha(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/** 判断字符是否为 ASCII 可见非空图形字符 */
function isAsciiGraphic(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 33 && code <= 126;
}

/** 判断字符是否为控制字符 */
function isControlChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** 按 ASCII 忽略大小写匹配前缀 */
function startsWithIgnoreAsciiCase(raw: string, prefix: string): boolean {
  return (
    raw.length >= prefix.length &&
    raw.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()
  );
}

/** 判断配置键名或查询参数名是否涉密 */
export function isSecretKey(rawKey: string): boolean {
  const lower = rawKey.trim().toLowerCase();
  if (!lower) return false;
  if (SECRET_KEYWORDS.some((kw) => lower.includes(kw))) {
    return true;
  }
  return lower.split(/[_.-]/).some((seg) => SECRET_SEGMENTS.has(seg));
}

/** 判断命令行标志名是否涉密 */
export function isSecretArgKey(rawKey: string): boolean {
  const trimmed = rawKey.trim();
  const clean = trimmed.replace(/^-+/, '');
  return trimmed === '-p' || isSecretKey(clean);
}

/** 判断日志、错误行或载荷中的键名是否涉密 */
export function isSensitivePayloadKey(rawKey: string): boolean {
  let normalized = '';
  let prevIsLowerOrDigit = false;
  for (let i = 0; i < rawKey.length; i += 1) {
    const ch = rawKey[i];
    const code = ch.charCodeAt(0);
    if (ch === '-' || ch === '.') {
      normalized += '_';
      prevIsLowerOrDigit = false;
    } else if (code >= 65 && code <= 90) {
      if (prevIsLowerOrDigit) {
        normalized += '_';
      }
      normalized += ch.toLowerCase();
      prevIsLowerOrDigit = false;
    } else {
      normalized += ch.toLowerCase();
      prevIsLowerOrDigit = (code >= 97 && code <= 122) || (code >= 48 && code <= 57);
    }
  }

  if (SENSITIVE_PAYLOAD_EXACT_OR_SUB.some((kw) => normalized.includes(kw))) {
    return true;
  }
  if (normalized.split('_').some((seg) => SENSITIVE_PAYLOAD_SEGMENTS.has(seg))) {
    return true;
  }
  if (normalized.includes('token')) {
    const isNonSecret =
      normalized === 'tokens' ||
      normalized.endsWith('_tokens') ||
      normalized.endsWith('token_count') ||
      normalized.endsWith('token_limit') ||
      normalized.endsWith('tokens_used') ||
      normalized === 'progress_token';
    return !isNonSecret;
  }
  return false;
}

/** 判断键名是否为 Cookie 请求或响应头 */
function isCookieHeaderKey(rawKey: string): boolean {
  const lower = rawKey.toLowerCase();
  return lower === 'cookie' || lower === 'set-cookie' || lower === 'set_cookie';
}

/** 判断值是否为模板变量或已脱敏占位符 */
export function isPreservedSecretValue(raw: string, preserveTemplate = true): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed.includes('••') || trimmed === '[REDACTED]' || trimmed === REDACTED_PLACEHOLDER) {
    return true;
  }
  return preserveTemplate && trimmed.includes('${');
}

/** 对单个凭据片段执行全遮蔽或保留短前后缀脱敏 */
export function maskSecretToken(value: string, mode: SecretMaskMode = 'full'): string {
  if (mode === 'full') {
    return REDACTED_MASK;
  }
  if (/[\r\n]/.test(value)) {
    return REDACTED_MASK;
  }
  if (value.length >= 12) {
    const prefixLen = Math.min(7, Math.max(4, value.indexOf('_') > 0 ? value.indexOf('_') + 4 : 6));
    const safePrefix = Math.min(prefixLen, value.length - 6);
    return `${value.slice(0, safePrefix)}••••••••••••${value.slice(-4)}`;
  }
  return REDACTED_MASK;
}

/** 判断字符串是否为合法 URI 协议头 */
function isValidUriScheme(scheme: string): boolean {
  return VALID_URI_SCHEME_RE.test(scheme);
}

/** 判断字符串是否以协议头加双斜杠起始 */
export function looksLikeUriWithScheme(raw: string): boolean {
  const trimmed = raw.trim();
  const rest =
    trimmed.length > 5 && startsWithIgnoreAsciiCase(trimmed, 'jdbc:') ? trimmed.slice(5) : trimmed;
  const split = splitOnce(rest, '://');
  if (!split) return false;
  return isValidUriScheme(split[0]);
}

/** 判断键名是否为合法 DSN 属性键 */
export function isValidDsnKey(key: string): boolean {
  return VALID_DSN_KEY_RE.test(key);
}

/** 判断段文本是否为独立的键值赋值而非 base64 填充尾部 */
function looksLikeDsnKvSegment(seg: string): boolean {
  const kv = splitOnce(seg, '=');
  if (!kv) return false;
  const [k, v] = kv;
  return isValidDsnKey(k.trim()) && v.length > 0 && !/^=+$/.test(v);
}

/** 剥离值外层成对单引号、双引号或 ODBC 花括号 */
function stripOuterQuotes(raw: string): string {
  if (raw.length >= 2) {
    const first = raw[0];
    const last = raw[raw.length - 1];
    if (
      (first === "'" && last === "'") ||
      (first === '"' && last === '"') ||
      (first === '{' && last === '}')
    ) {
      return raw.slice(1, -1);
    }
  }
  return raw.replace(/^['"]+|['"]+$/g, '');
}

/** 检查文本是否在引号或 ODBC 花括号之外包含分号 */
function hasUnquotedSemicolon(raw: string): boolean {
  let quote: string | null = null;
  let inBrace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (inBrace) {
      if (ch === '}') {
        inBrace = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '{' && (i === 0 || raw[i - 1] !== '$')) {
      inBrace = true;
    } else if (ch === ';') {
      return true;
    }
  }
  return false;
}

/** 在引号与 ODBC 花括号之外按分号切分 DSN 段 */
function splitDsnBySemicolon(raw: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let inBrace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote !== null) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (inBrace) {
      if (ch === '}') {
        inBrace = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '{' && (i === 0 || raw[i - 1] !== '$')) {
      inBrace = true;
    } else if (ch === ';') {
      out.push(raw.slice(start, i));
      start = i + 1;
    }
  }
  out.push(raw.slice(start));
  return out;
}

/** 按空白切分引号感知的词元并保留前导与尾部空白 */
export function tokenizeQuotedWhitespace(raw: string): {
  tokens: Array<[string, string]>;
  trailingWs: string;
} {
  const tokens: Array<[string, string]> = [];
  let i = 0;

  while (i < raw.length) {
    const wsStart = i;
    while (i < raw.length && /\s/.test(raw[i])) {
      i += 1;
    }
    const ws = raw.slice(wsStart, i);
    if (i >= raw.length) {
      return { tokens, trailingWs: ws };
    }

    const tokStart = i;
    let quote: string | null = null;
    while (i < raw.length) {
      const ch = raw[i];
      if (quote !== null) {
        if (ch === '\\' && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        i += 1;
        continue;
      }
      if (/\s/.test(ch)) {
        break;
      }
      if ((ch === "'" || ch === '"') && (i === tokStart || raw[i - 1] === '=')) {
        quote = ch;
        i += 1;
        continue;
      }
      i += 1;
    }
    tokens.push([ws, raw.slice(tokStart, i)]);
  }

  return { tokens, trailingWs: '' };
}

/** 判断认证键值首词是否为标准认证方案 */
function isAuthSchemeWord(key: string, val: string): boolean {
  if (key.trim().toLowerCase() !== 'authorization') return false;
  const lower = val.toLowerCase();
  return lower === 'bearer' || lower === 'basic' || lower === 'token' || lower === 'digest';
}

/** 判断字符是否为自由文本中网址或凭据的终止边界 */
function isTextTokenDelimiter(ch: string): boolean {
  return /\s/.test(ch) || isControlChar(ch) || TEXT_TOKEN_DELIMITERS.has(ch);
}

/** 判断字符是否可作为凭据值主体字符 */
function isCredentialValueChar(ch: string): boolean {
  return isAsciiGraphic(ch) && !CREDENTIAL_STOP_CHARS.has(ch);
}

/** 匹配常见高特征密钥前缀并返回总长度 */
function matchKnownSecretToken(rest: string): number | null {
  for (const [prefix, minTail] of KNOWN_SECRET_PREFIXES) {
    if (rest.startsWith(prefix)) {
      let tailLen = 0;
      for (let idx = prefix.length; idx < rest.length; idx += 1) {
        const ch = rest[idx];
        if (isAsciiAlnum(ch) || ch === '_' || ch === '-') {
          tailLen += 1;
        } else {
          break;
        }
      }
      if (tailLen >= minTail) {
        return prefix.length + tailLen;
      }
    }
  }
  return null;
}

/** 扫描赋值右侧的值区间，返回完整结束位置与去引号内容区间 */
function scanAssignedValue(
  raw: string,
  valStart: number,
): [valEnd: number, innerStart: number, innerEnd: number] | null {
  if (valStart >= raw.length) return null;
  const first = raw[valStart];
  if (first === '"' || first === "'") {
    const innerStart = valStart + 1;
    let j = innerStart;
    while (j < raw.length) {
      if (raw[j] === '\\' && j + 1 < raw.length) {
        j += 2;
        continue;
      }
      if (raw[j] === first) {
        return [j + 1, innerStart, j];
      }
      if (raw[j] === '\r' || raw[j] === '\n') {
        break;
      }
      j += 1;
    }
    return j > innerStart ? [j, innerStart, j] : null;
  }

  let end = valStart;
  while (end < raw.length) {
    const ch = raw[end];
    if (isTextTokenDelimiter(ch) || ch === ',' || ch === ';' || ch === '&') {
      break;
    }
    end += 1;
  }
  return end > valStart ? [end, valStart, end] : null;
}

/** 扫描 Cookie 或 Set-Cookie 的整行或引号内值区间 */
function scanCookieAssignedValue(
  raw: string,
  valStart: number,
): [valEnd: number, innerStart: number, innerEnd: number] | null {
  if (valStart >= raw.length) return null;
  if (raw[valStart] === '"' || raw[valStart] === "'") {
    return scanAssignedValue(raw, valStart);
  }
  let end = valStart;
  while (end < raw.length) {
    const ch = raw[end];
    if (ch === '\r' || ch === '\n' || ch === '"' || ch === "'" || ch === '`' || isControlChar(ch)) {
      break;
    }
    end += 1;
  }
  let trimmedEnd = end;
  while (trimmedEnd > valStart && (raw[trimmedEnd - 1] === ' ' || raw[trimmedEnd - 1] === '\t')) {
    trimmedEnd -= 1;
  }
  return trimmedEnd > valStart ? [end, valStart, trimmedEnd] : null;
}

/** 脱敏文本中的 Bearer 令牌与常见密钥前缀 */
export function redactBearerAndTokenPrefixesWith(
  raw: string,
  mask: string | SecretMasker = REDACTED_MASK,
  preserveTemplate = true,
): string {
  const maskFn: SecretMasker = typeof mask === 'function' ? mask : () => mask;
  const fixedMask = typeof mask === 'string' ? mask : null;
  let out = '';
  let cursor = 0;
  let i = 0;

  while (i < raw.length) {
    if (preserveTemplate && raw[i] === '$' && raw[i + 1] === '{') {
      const closeIdx = raw.indexOf('}', i + 2);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        continue;
      }
    }

    const prevIsWord = i > 0 && (isAsciiAlnum(raw[i - 1]) || raw[i - 1] === '_');
    if (!prevIsWord) {
      if (raw.length - i > 7 && startsWithIgnoreAsciiCase(raw.slice(i), 'bearer ')) {
        let valStart = i + 7;
        while (valStart < raw.length && raw[valStart] === ' ') {
          valStart += 1;
        }
        if (fixedMask && raw.startsWith(fixedMask, valStart)) {
          i = valStart + fixedMask.length;
          continue;
        }
        if (raw[valStart] === '"' || raw[valStart] === "'") {
          const scanned = scanAssignedValue(raw, valStart);
          if (scanned) {
            const [valEnd, innerStart, innerEnd] = scanned;
            const inner = raw.slice(innerStart, innerEnd);
            const isTemplate = preserveTemplate ? inner.includes('${') : inner.startsWith('${');
            const alreadyMasked =
              inner === fixedMask ||
              inner.includes('••') ||
              inner === REDACTED_PLACEHOLDER ||
              inner === '[REDACTED]';
            if (inner.length > 0 && !alreadyMasked && !isTemplate) {
              out += raw.slice(cursor, innerStart);
              out += maskFn(inner);
              cursor = innerEnd;
              i = valEnd;
              continue;
            }
          }
        } else {
          let valEnd = valStart;
          while (valEnd < raw.length && isCredentialValueChar(raw[valEnd])) {
            valEnd += 1;
          }
          if (valEnd > valStart) {
            const tok = raw.slice(valStart, valEnd);
            const isTemplate = preserveTemplate ? tok.includes('${') : tok.startsWith('${');
            const alreadyMasked =
              tok === fixedMask ||
              tok.includes('••') ||
              tok === REDACTED_PLACEHOLDER ||
              tok === '[REDACTED]';
            if (!alreadyMasked && !isTemplate) {
              out += raw.slice(cursor, valStart);
              out += maskFn(tok);
              cursor = valEnd;
              i = valEnd;
              continue;
            }
          }
        }
      }

      const tokLen = matchKnownSecretToken(raw.slice(i));
      if (tokLen !== null) {
        const absEnd = i + tokLen;
        const tok = raw.slice(i, absEnd);
        out += raw.slice(cursor, i);
        out += maskFn(tok);
        cursor = absEnd;
        i = absEnd;
        continue;
      }
    }
    i += 1;
  }

  if (cursor === 0) return raw;
  return out + raw.slice(cursor);
}

/** 在模板变量外部按首个冒号拆分用户信息 */
function splitUserinfoOutsideTemplate(userinfo: string): [string, string] | null {
  let inTemplate = false;
  for (let i = 0; i < userinfo.length; i += 1) {
    if (!inTemplate && userinfo[i] === '$' && userinfo[i + 1] === '{') {
      inTemplate = true;
      i += 1;
      continue;
    }
    if (inTemplate && userinfo[i] === '}') {
      inTemplate = false;
      continue;
    }
    if (!inTemplate && userinfo[i] === ':') {
      return [userinfo.slice(0, i), userinfo.slice(i + 1)];
    }
  }
  return null;
}

/** 脱敏网址用户信息段 */
function redactUrlUserinfoCore(
  basePart: string,
  maskFn: SecretMasker,
  redactAll: boolean,
  preserveTemplate: boolean,
): string {
  const schemeSplit = splitOnce(basePart, '://');
  if (!schemeSplit) return basePart;
  const [scheme, afterScheme] = schemeSplit;
  if (!isValidUriScheme(scheme)) return basePart;

  const slashIdx = afterScheme.indexOf('/');
  const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  const pathRest = slashIdx === -1 ? '' : afterScheme.slice(slashIdx);

  const authSplit = rsplitOnce(authority, '@');
  if (!authSplit) return basePart;
  const [userinfo, hostPart] = authSplit;
  if (!userinfo) return basePart;

  if (redactAll) {
    return `${scheme}://${maskFn(userinfo)}@${hostPart}${pathRest}`;
  }

  const userPass = splitUserinfoOutsideTemplate(userinfo);
  if (userPass) {
    const [user, pass] = userPass;
    if (pass && !isPreservedSecretValue(pass, preserveTemplate)) {
      return `${scheme}://${user}:${maskFn(pass)}@${hostPart}${pathRest}`;
    }
    return basePart;
  }

  if (!isPreservedSecretValue(userinfo, preserveTemplate)) {
    return `${scheme}://${maskFn(userinfo)}@${hostPart}${pathRest}`;
  }
  return basePart;
}

/** 脱敏键值对串中的凭据参数 */
function redactKvPairsCore(
  raw: string,
  maskFn: SecretMasker,
  redactAll: boolean,
  preserveTemplate: boolean,
): string {
  return raw
    .split('&')
    .map((seg) => {
      const kv = splitOnce(seg, '=');
      if (kv) {
        const [k, v] = kv;
        const shouldRedact =
          v.length > 0 &&
          (redactAll || (isSecretKey(k) && !isPreservedSecretValue(v, preserveTemplate)));
        if (shouldRedact) {
          return `${k}=${maskFn(v)}`;
        }
        if (v.includes(';') && v.includes('=')) {
          return redactDsnSegmentsCore(seg, maskFn, preserveTemplate);
        }
        return seg;
      }
      if (redactAll && seg.length > 0) {
        return maskFn(seg);
      }
      return seg;
    })
    .join('&');
}

/** 脱敏网址锚点中的凭据键值对 */
function redactUrlFragmentCore(
  frag: string,
  maskFn: SecretMasker,
  redactAll: boolean,
  preserveTemplate: boolean,
): string {
  if (!frag.includes('=')) return frag;
  return redactKvPairsCore(frag, maskFn, redactAll, preserveTemplate);
}

/** 脱敏标准 URI 与可选 JDBC 分号属性段 */
function redactUrlInnerCore(
  rawUrl: string,
  maskFn: SecretMasker,
  redactAll: boolean,
  preserveTemplate: boolean,
  isJdbc: boolean,
): string {
  const fragSplit = splitOnce(rawUrl, '#');
  const beforeFrag = fragSplit ? fragSplit[0] : rawUrl;
  const fragOpt = fragSplit
    ? redactUrlFragmentCore(fragSplit[1], maskFn, redactAll, preserveTemplate)
    : null;

  const querySplit = splitOnce(beforeFrag, '?');
  const basePart = querySplit ? querySplit[0] : beforeFrag;
  const queryOpt = querySplit ? querySplit[1] : null;

  let cleanBase: string;
  if (isJdbc) {
    const semiSplit = splitOnce(basePart, ';');
    if (semiSplit) {
      const [uriHead, semiProps] = semiSplit;
      const cleanHead = redactUrlUserinfoCore(uriHead, maskFn, redactAll, preserveTemplate);
      const cleanProps = redactDsnSegmentsCore(semiProps, maskFn, preserveTemplate);
      cleanBase = `${cleanHead};${cleanProps}`;
    } else {
      cleanBase = redactUrlUserinfoCore(basePart, maskFn, redactAll, preserveTemplate);
    }
  } else {
    cleanBase = redactUrlUserinfoCore(basePart, maskFn, redactAll, preserveTemplate);
  }

  if (queryOpt === null) {
    return fragOpt !== null ? `${cleanBase}#${fragOpt}` : cleanBase;
  }
  if (queryOpt === '') {
    return fragOpt !== null ? `${cleanBase}?#${fragOpt}` : `${cleanBase}?`;
  }

  const rebuilt = redactKvPairsCore(queryOpt, maskFn, redactAll, preserveTemplate);
  return fragOpt !== null ? `${cleanBase}?${rebuilt}#${fragOpt}` : `${cleanBase}?${rebuilt}`;
}

/** 按指定脱敏函数处理网址用户信息、查询参数、JDBC 属性与锚点凭据 */
export function redactUrlWithMasker(
  rawUrl: string,
  maskFn: SecretMasker,
  redactAll = false,
  preserveTemplate = true,
): string {
  if (rawUrl.length > 5 && startsWithIgnoreAsciiCase(rawUrl, 'jdbc:')) {
    const prefix = rawUrl.slice(0, 5);
    const inner = redactUrlInnerCore(rawUrl.slice(5), maskFn, redactAll, preserveTemplate, true);
    return `${prefix}${inner}`;
  }
  return redactUrlInnerCore(rawUrl, maskFn, redactAll, preserveTemplate, false);
}

/** 脱敏网址用户信息、查询参数、JDBC 属性与锚点凭据 */
export function redactUrlWith(
  rawUrl: string,
  mask = REDACTED_MASK,
  redactAll = false,
  preserveTemplate = true,
): string {
  return redactUrlWithMasker(rawUrl, () => mask, redactAll, preserveTemplate);
}

/** 脱敏非涉密 DSN 字段值内嵌的网址或裸令牌 */
function redactNonSecretDsnValueCore(
  val: string,
  maskFn: SecretMasker,
  preserveTemplate: boolean,
): string {
  if (looksLikeUriWithScheme(val)) {
    return redactUrlWithMasker(val, maskFn, false, preserveTemplate);
  }
  return redactBearerAndTokenPrefixesWith(val, maskFn, preserveTemplate);
}

/** 脱敏分号或空格分隔的数据库连接串键值段 */
function redactDsnSegmentsCore(
  raw: string,
  maskFn: SecretMasker,
  preserveTemplate: boolean,
): string {
  if (hasUnquotedSemicolon(raw)) {
    const segments = splitDsnBySemicolon(raw);
    const parts: string[] = [];
    let idx = 0;
    while (idx < segments.length) {
      const seg = segments[idx];
      const kv = splitOnce(seg, '=');
      if (kv && isValidDsnKey(kv[0].trim())) {
        const [k, v] = kv;
        if (isSecretKey(k.trim())) {
          let endIdx = idx;
          while (endIdx + 1 < segments.length) {
            const nextSeg = segments[endIdx + 1];
            if (!nextSeg.trim() || looksLikeDsnKvSegment(nextSeg)) {
              break;
            }
            endIdx += 1;
          }
          const combinedVal =
            endIdx === idx ? v : [v, ...segments.slice(idx + 1, endIdx + 1)].join(';');
          const cleanVal = stripOuterQuotes(combinedVal.trim());
          if (cleanVal.length > 0 && !isPreservedSecretValue(cleanVal, preserveTemplate)) {
            parts.push(`${k}=${maskFn(cleanVal)}`);
          } else {
            for (let j = idx; j <= endIdx; j += 1) {
              parts.push(segments[j]);
            }
          }
          idx = endIdx + 1;
          continue;
        }
        const cleanV = redactNonSecretDsnValueCore(v, maskFn, preserveTemplate);
        parts.push(`${k}=${cleanV}`);
        idx += 1;
        continue;
      }
      parts.push(redactBearerAndTokenPrefixesWith(seg, maskFn, preserveTemplate));
      idx += 1;
    }
    return parts.join(';');
  }

  const { tokens, trailingWs } = tokenizeQuotedWhitespace(raw);
  let out = '';
  let idx = 0;
  while (idx < tokens.length) {
    const [ws, tok] = tokens[idx];
    out += ws;
    const kv = splitOnce(tok, '=');
    if (kv && isValidDsnKey(kv[0])) {
      const [k, v] = kv;
      if (isSecretKey(k)) {
        const isQuoted = v.startsWith("'") || v.startsWith('"');
        let endIdx = idx;
        if (!isQuoted) {
          const forceNext = isAuthSchemeWord(k, v);
          while (endIdx + 1 < tokens.length) {
            const nextTok = tokens[endIdx + 1][1];
            const isForcedCred = forceNext && endIdx === idx;
            if (!isForcedCred && looksLikeDsnKvSegment(nextTok)) {
              break;
            }
            endIdx += 1;
          }
        }
        let combinedVal = v;
        for (let j = idx + 1; j <= endIdx; j += 1) {
          combinedVal += tokens[j][0] + tokens[j][1];
        }
        const cleanVal = stripOuterQuotes(combinedVal.trim());
        if (cleanVal.length > 0 && !isPreservedSecretValue(cleanVal, preserveTemplate)) {
          out += `${k}=${maskFn(cleanVal)}`;
        } else {
          out += tok;
          for (let j = idx + 1; j <= endIdx; j += 1) {
            out += tokens[j][0] + tokens[j][1];
          }
        }
        idx = endIdx + 1;
        continue;
      }
      const cleanV = redactNonSecretDsnValueCore(v, maskFn, preserveTemplate);
      out += `${k}=${cleanV}`;
      idx += 1;
      continue;
    }
    out += tok;
    idx += 1;
  }
  out += trailingWs;
  return redactBearerAndTokenPrefixesWith(out, maskFn, preserveTemplate);
}

/** 脱敏请求头键值对中的凭据值 */
export function tryRedactHeaderValue(
  raw: string,
  mask = REDACTED_MASK,
  preserveTemplate = true,
): string | null {
  const split = splitOnce(raw, ':');
  if (!split) return null;
  const [name, rest] = split;
  if (rest.startsWith('//') || rest.startsWith('\\')) return null;

  const trimmedName = name.trim();
  if (!trimmedName || !VALID_HEADER_NAME_RE.test(trimmedName) || !isSecretKey(trimmedName)) {
    return null;
  }

  const trimmedVal = rest.trim();
  if (!trimmedVal) return raw;

  const leadingWsLen = rest.length - rest.trimStart().length;
  const ws = rest.slice(0, leadingWsLen);

  if (trimmedName.toLowerCase() === 'authorization') {
    for (const scheme of AUTH_SCHEMES) {
      if (trimmedVal.length > scheme.length && startsWithIgnoreAsciiCase(trimmedVal, scheme)) {
        const schemePrefix = trimmedVal.slice(0, scheme.length);
        const secretPart = trimmedVal.slice(scheme.length).trimStart();
        if (!secretPart || (preserveTemplate && secretPart.includes('${'))) {
          return raw;
        }
        return `${name}:${ws}${schemePrefix}${mask}`;
      }
    }
  }

  if (preserveTemplate && trimmedVal.includes('${')) {
    return raw;
  }
  return `${name}:${ws}${mask}`;
}

/** 对已知涉密键对应的值执行全遮蔽或保留短前后缀脱敏 */
export function redactSecretValue(
  raw: string,
  options?: { mode?: SecretMaskMode; preserveTemplate?: boolean },
): string {
  const mode = options?.mode ?? 'full';
  const preserveTemplate = options?.preserveTemplate ?? true;
  const trimmed = raw.trim();
  if (!trimmed || isPreservedSecretValue(trimmed, preserveTemplate)) {
    return raw;
  }
  if (mode === 'full') {
    return REDACTED_MASK;
  }
  if (looksLikeUriWithScheme(trimmed)) {
    return redactUrlWithMasker(
      raw,
      (secret) => maskSecretToken(secret, 'partial'),
      false,
      preserveTemplate,
    );
  }
  const authMatch = AUTH_SCHEME_VALUE_RE.exec(trimmed);
  if (authMatch) {
    const [, scheme, ws, secretPart] = authMatch;
    if (isPreservedSecretValue(secretPart, preserveTemplate)) {
      return raw;
    }
    return `${scheme}${ws}${maskSecretToken(secretPart, 'partial')}`;
  }
  return maskSecretToken(trimmed, 'partial');
}

/** 脱敏单个位置参数中的连接串、请求头、DSN 或裸令牌 */
export function redactPositionalValue(
  raw: string,
  mask = REDACTED_MASK,
  preserveTemplate = true,
): string {
  if (looksLikeUriWithScheme(raw)) {
    return redactUrlWith(raw, mask, false, preserveTemplate);
  }
  const headerMasked = tryRedactHeaderValue(raw, mask, preserveTemplate);
  if (headerMasked !== null) {
    return headerMasked;
  }
  if (raw.includes('=') && (/\s/.test(raw) || raw.includes(';'))) {
    return redactDsnSegmentsCore(raw, () => mask, preserveTemplate);
  }
  const kv = splitOnce(raw, '=');
  if (kv && isValidDsnKey(kv[0].trim()) && isSecretKey(kv[0].trim())) {
    const [lhs, rhs] = kv;
    const cleanVal = stripOuterQuotes(rhs.trim());
    if (cleanVal.length > 0 && !isPreservedSecretValue(cleanVal, preserveTemplate)) {
      return `${lhs}=${mask}`;
    }
    return raw;
  }
  return redactBearerAndTokenPrefixesWith(raw, mask, preserveTemplate);
}

/** 按键名与值内容脱敏键值映射 */
export function redactSecretMap(
  map: Record<string, string> | undefined,
  mask = REDACTED_MASK,
  preserveTemplate = true,
): Record<string, string> | undefined {
  if (!map) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (isSecretKey(k) && v.length > 0 && (!preserveTemplate || !v.includes('${'))) {
      out[k] = mask;
    } else {
      out[k] = redactPositionalValue(v, mask, preserveTemplate);
    }
  }
  return out;
}

/** 脱敏命令行参数数组与位置连接串凭据 */
export function redactArgsWith(
  args: readonly string[],
  mask = REDACTED_MASK,
  preserveTemplate = true,
): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (looksLikeUriWithScheme(arg)) {
      out.push(redactUrlWith(arg, mask, false, preserveTemplate));
      i += 1;
      continue;
    }

    const kv = splitOnce(arg, '=');
    if (kv) {
      const [lhs, rhs] = kv;
      const isFlagKv = arg.startsWith('-') && !/\s/.test(lhs) && !lhs.includes(';');
      const isPlainKv = !/\s/.test(arg) && !arg.includes(';') && !lhs.includes(':');
      if (isFlagKv || isPlainKv) {
        if (isSecretArgKey(lhs)) {
          if (rhs.length > 0 && (!preserveTemplate || !rhs.includes('${'))) {
            out.push(`${lhs}=${mask}`);
          } else {
            out.push(arg);
          }
        } else {
          out.push(`${lhs}=${redactPositionalValue(rhs, mask, preserveTemplate)}`);
        }
        i += 1;
        continue;
      }
    }

    const next = args[i + 1];
    if (
      arg.startsWith('-') &&
      !arg.includes('=') &&
      isSecretArgKey(arg) &&
      next !== undefined &&
      !next.startsWith('-') &&
      next.length > 0 &&
      (!preserveTemplate || !next.includes('${'))
    ) {
      out.push(arg);
      out.push(mask);
      i += 2;
      continue;
    }

    out.push(redactPositionalValue(arg, mask, preserveTemplate));
    i += 1;
  }
  return out;
}

/** 脱敏文本中内嵌的各类协议连接地址与查询值 */
function redactEmbeddedUrls(raw: string, mask = REDACTED_PLACEHOLDER): string {
  let out = '';
  let cursor = 0;
  let searchFrom = 0;

  while (searchFrom < raw.length) {
    const colonIdx = raw.indexOf('://', searchFrom);
    if (colonIdx === -1) break;

    let schemeStart = colonIdx;
    while (schemeStart > cursor) {
      const prev = raw[schemeStart - 1];
      if (isAsciiAlnum(prev) || prev === '+' || prev === '-' || prev === '.') {
        schemeStart -= 1;
      } else {
        break;
      }
    }

    const scheme = raw.slice(schemeStart, colonIdx);
    if (!isValidUriScheme(scheme)) {
      searchFrom = colonIdx + 3;
      continue;
    }

    const urlStart =
      schemeStart >= cursor + 5 &&
      startsWithIgnoreAsciiCase(raw.slice(schemeStart - 5, schemeStart), 'jdbc:') &&
      (schemeStart === 5 || !(isAsciiAlnum(raw[schemeStart - 6]) || raw[schemeStart - 6] === '_'))
        ? schemeStart - 5
        : schemeStart;

    out += raw.slice(cursor, urlStart);
    const afterSlashes = colonIdx + 3;
    let end = afterSlashes;
    while (end < raw.length && !isTextTokenDelimiter(raw[end])) {
      end += 1;
    }
    out += redactUrlWith(raw.slice(urlStart, end), mask, true, false);
    cursor = end;
    searchFrom = end;
  }

  if (cursor === 0) return raw;
  return out + raw.slice(cursor);
}

/** 脱敏行内键值赋值、请求头与命令行标志参数值 */
function redactInlineKeyValues(raw: string, mask = REDACTED_PLACEHOLDER): string {
  let out = '';
  let cursor = 0;
  let i = 0;

  while (i < raw.length) {
    if (raw[i] === '-' && (i === 0 || /\s/.test(raw[i - 1]))) {
      let flagEnd = i + 1;
      if (flagEnd < raw.length && raw[flagEnd] === '-') {
        flagEnd += 1;
      }
      const nameStart = flagEnd;
      while (
        flagEnd < raw.length &&
        (isAsciiAlnum(raw[flagEnd]) || raw[flagEnd] === '-' || raw[flagEnd] === '_')
      ) {
        flagEnd += 1;
      }
      const flagStr = raw.slice(i, flagEnd);
      const flagName = raw.slice(nameStart, flagEnd);
      const isSecFlag =
        flagStr === '-p' || (flagStr.startsWith('--') && isSensitivePayloadKey(flagName));
      if (isSecFlag && flagEnd < raw.length && raw[flagEnd] === ' ') {
        let valStart = flagEnd;
        while (valStart < raw.length && raw[valStart] === ' ') {
          valStart += 1;
        }
        if (valStart < raw.length && raw[valStart] !== '-' && !raw.startsWith(mask, valStart)) {
          const scanned = scanAssignedValue(raw, valStart);
          if (scanned) {
            const [valEnd, innerStart, innerEnd] = scanned;
            if (innerEnd > innerStart && !raw.slice(innerStart, innerEnd).startsWith('${')) {
              out += raw.slice(cursor, innerStart);
              out += mask;
              cursor = innerEnd;
              i = valEnd;
              continue;
            }
          }
        }
      }
    }

    const quoteChar = (raw[i] === '"' || raw[i] === "'") && i + 1 < raw.length ? raw[i] : null;
    const keyStart = quoteChar !== null ? i + 1 : i;
    const prevOk =
      i === 0 || quoteChar !== null || (!isAsciiAlnum(raw[i - 1]) && raw[i - 1] !== '_');

    if (prevOk && keyStart < raw.length && isAsciiAlpha(raw[keyStart])) {
      let keyEnd = keyStart + 1;
      while (
        keyEnd < raw.length &&
        (isAsciiAlnum(raw[keyEnd]) ||
          raw[keyEnd] === '_' ||
          raw[keyEnd] === '-' ||
          raw[keyEnd] === '.')
      ) {
        keyEnd += 1;
      }
      const keyStr = raw.slice(keyStart, keyEnd);
      let afterKey = keyEnd;
      let quoteMatched = true;
      if (quoteChar !== null) {
        if (afterKey < raw.length && raw[afterKey] === quoteChar) {
          afterKey += 1;
        } else {
          quoteMatched = false;
        }
      }

      if (quoteMatched && isSensitivePayloadKey(keyStr)) {
        while (afterKey < raw.length && (raw[afterKey] === ' ' || raw[afterKey] === '\t')) {
          afterKey += 1;
        }
        if (afterKey < raw.length && (raw[afterKey] === '=' || raw[afterKey] === ':')) {
          const sep = raw[afterKey];
          const isScheme = sep === ':' && raw.startsWith('//', afterKey + 1);
          if (!isScheme) {
            let valStart = afterKey + 1;
            while (valStart < raw.length && (raw[valStart] === ' ' || raw[valStart] === '\t')) {
              valStart += 1;
            }
            if (keyStr.toLowerCase() === 'authorization') {
              for (const prefix of ['basic ', 'token ', 'digest ']) {
                if (
                  raw.length - valStart > prefix.length &&
                  startsWithIgnoreAsciiCase(raw.slice(valStart), prefix)
                ) {
                  valStart += prefix.length;
                  while (valStart < raw.length && raw[valStart] === ' ') {
                    valStart += 1;
                  }
                  break;
                }
              }
            }
            if (raw.startsWith(mask, valStart)) {
              i = valStart + mask.length;
              continue;
            }
            if (startsWithIgnoreAsciiCase(raw.slice(valStart), 'bearer ')) {
              const afterBearer = raw.slice(valStart + 7).replace(/^ +/, '');
              const afterQuote = afterBearer.replace(/^["']+/, '');
              if (afterQuote.startsWith(mask) || afterQuote.startsWith('${')) {
                i = valStart;
                continue;
              }
              valStart += 7;
              while (valStart < raw.length && raw[valStart] === ' ') {
                valStart += 1;
              }
            }
            const scanned = isCookieHeaderKey(keyStr)
              ? scanCookieAssignedValue(raw, valStart)
              : scanAssignedValue(raw, valStart);
            if (scanned) {
              const [valEnd, innerStart, innerEnd] = scanned;
              const valSlice = raw.slice(innerStart, innerEnd);
              if (valSlice.length > 0 && valSlice !== mask && !valSlice.startsWith('${')) {
                out += raw.slice(cursor, innerStart);
                out += mask;
                cursor = innerEnd;
                i = valEnd;
                continue;
              }
            }
          }
        }
      }
    }

    i += 1;
  }

  if (cursor === 0) return raw;
  return out + raw.slice(cursor);
}

/** 脱敏错误消息与日志行中的连接凭据、Bearer 令牌与密钥键值 */
export function redactErrorText(raw: string, mask = REDACTED_PLACEHOLDER): string {
  if (!raw) return '';
  const afterUrls = redactEmbeddedUrls(raw, mask);
  const afterTokens = redactBearerAndTokenPrefixesWith(afterUrls, mask, false);
  return redactInlineKeyValues(afterTokens, mask);
}

/** 构造与后端一致的上游定义脱敏副本 */
export function redactUpstreamDefinition(def: UpstreamDef): UpstreamDef {
  return {
    ...def,
    env: redactSecretMap(def.env, REDACTED_MASK, true),
    headers: redactSecretMap(def.headers, REDACTED_MASK, true),
    args: def.args ? redactArgsWith(def.args, REDACTED_MASK, true) : def.args,
    url: def.url ? redactUrlWith(def.url, REDACTED_MASK, false, true) : def.url,
  };
}

/** 格式化脱敏后的上游连接端点摘要 */
export function formatRedactedUpstreamEndpoint(source: {
  transport: TransportKind;
  command?: string | null;
  args?: readonly string[];
  url?: string | null;
}): string {
  if (source.transport === 'stdio') {
    const cmd = (source.command || '').trim();
    const safeCmd = cmd ? redactPositionalValue(cmd, REDACTED_MASK, true) : '';
    const safeArgs = redactArgsWith(source.args ?? [], REDACTED_MASK, true);
    return formatUpstreamEndpoint({
      transport: 'stdio',
      command: safeCmd,
      args: safeArgs,
    });
  }
  const rawUrl = (source.url || '').trim();
  return rawUrl ? redactUrlWith(rawUrl, REDACTED_MASK, false, true) : '';
}

/** 按草稿变更状态生成脱敏后的 JSON 预览 */
export function resolveRedactedUpstreamJsonPreview(params: {
  name: string;
  original: UpstreamDef;
  originalRedacted: UpstreamDef;
  draft: UpstreamDef;
  forceDraft?: boolean;
}): { changed: boolean; json: string } {
  const changed =
    Boolean(params.forceDraft) ||
    serializeUpstreamToJson(params.name, params.draft) !==
      serializeUpstreamToJson(params.name, params.original);
  const target = changed ? redactUpstreamDefinition(params.draft) : params.originalRedacted;
  return {
    changed,
    json: serializeUpstreamToJson(params.name, target),
  };
}
