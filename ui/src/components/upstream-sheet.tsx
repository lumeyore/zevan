import {
  CheckCircle,
  Code,
  Eye,
  EyeSlash,
  Lightning,
  Trash,
  WarningCircle,
  X,
} from '@phosphor-icons/react';
import { type ClipboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { DesktopSwitch } from '@/components/desktop-switch';
import { InfoTooltip } from '@/components/info-tooltip';
import { type ButtonState, StatefulButton } from '@/components/motion/button/stateful';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Label, Textarea } from '@/components/ui/input';
import { AppDrawer } from '@/components/ui/overlays';
import {
  IconPickerPopover,
  normalizeUpstreamIconValue,
  UpstreamIconButton,
} from '@/components/upstream-icon';
import {
  type AgentVisibilityMode,
  buildAgentVisibilityRules,
  deriveAgentVisibilityState,
  UpstreamVisibilityEditor,
  validateAgentVisibilityState,
} from '@/components/upstream-visibility-editor';
import {
  apiRequest,
  type ShareScope,
  type TestConnectionResult,
  type TokensResponse,
  type TransportKind,
  type UpstreamDef,
  type UpstreamDetail,
} from '@/lib/api';
import {
  formatConnectionError,
  formatDuration,
  formatDurationExactMs,
  getErrorMessage,
  kvToLines,
  normalizeVisibilityClientId,
  parseKvInput,
} from '@/lib/format';
import { redactSecretMap, resolveRedactedUpstreamJsonPreview } from '@/lib/redact';
import { useTheme } from '@/lib/theme';
import { appToast } from '@/lib/toast';
import {
  formatUpstreamJsonOnPaste,
  type ParsedServiceCandidate,
  parseSingleUpstreamJson,
  resolveCandidateServiceName,
  serializeUpstreamToJson,
  syncServiceIconInJson,
  syncServiceNameInJson,
  UPSTREAM_JSON_PLACEHOLDER,
  type UpstreamFormDraft,
  validateUpstreamSlug,
} from '@/lib/upstream-json';
import { cn } from '@/lib/utils';

type ConfigMode = 'form' | 'json';

/** 校验远程服务地址格式 */
function validateRemoteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '请填写服务 URL';
  }
  if (
    !trimmed.startsWith('http://') &&
    !trimmed.startsWith('https://') &&
    !trimmed.startsWith('${')
  ) {
    return 'URL 须以 http://、https:// 或环境变量模板开头';
  }
  return null;
}

function FieldLabel({ label, tip, required }: { label: string; tip?: string; required?: boolean }) {
  if (!tip) return <Label required={required}>{label}</Label>;
  return (
    <div className="inline-flex items-center gap-1">
      <Label required={required} className="shrink-0">
        {label}
      </Label>
      <InfoTooltip content={tip} ariaLabel={`${label}说明`} side="top" />
    </div>
  );
}

export interface UpstreamSavedContext {
  scope: string;
  name: string;
  autoProbing: boolean;
}

interface UpstreamSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: UpstreamDetail | null;
  defaultScope?: string;
  projects: string[];
  onSaved: (saved?: UpstreamSavedContext) => void;
}

export function UpstreamSheet({
  open,
  onOpenChange,
  detail,
  defaultScope = 'global',
  projects,
  onSaved,
}: UpstreamSheetProps) {
  const { resolved } = useTheme();
  const isDark = resolved === 'dark';
  const isEdit = Boolean(detail?.revision);

  const [mode, setMode] = useState<ConfigMode>('form');
  const [formTouched, setFormTouched] = useState(false);

  const [scope, setScope] = useState(defaultScope);
  const [name, setName] = useState('');
  const [namePinnedByUser, setNamePinnedByUser] = useState(false);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [icon, setIcon] = useState<string | undefined>(undefined);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const iconButtonRef = useRef<HTMLButtonElement | null>(null);
  const [transport, setTransport] = useState<TransportKind>('stdio');
  const [share, setShare] = useState<string>('__default__');
  const [startupTimeoutSec, setStartupTimeoutSec] = useState('3000');
  const [enabled, setEnabled] = useState(true);

  const [command, setCommand] = useState('npx');
  const [cwd, setCwd] = useState('');
  const [argsText, setArgsText] = useState('');
  const [envText, setEnvText] = useState('');
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');
  const [showSecrets, setShowSecrets] = useState(false);
  const [secretsEdited, setSecretsEdited] = useState(false);
  const [jsonEdited, setJsonEdited] = useState(false);

  const [allowCsv, setAllowCsv] = useState('');
  const [denyCsv, setDenyCsv] = useState('');

  // 客户端可见性规则状态
  const [agentMode, setAgentMode] = useState<AgentVisibilityMode>('all');
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [registeredTokens, setRegisteredTokens] = useState<TokensResponse['entryTokens']>([]);

  // 提交触发的行内校验错误状态
  const [nameSubmitError, setNameSubmitError] = useState<string | null>(null);
  const [commandSubmitError, setCommandSubmitError] = useState<string | null>(null);
  const [urlSubmitError, setUrlSubmitError] = useState<string | null>(null);
  const [agentSubmitError, setAgentSubmitError] = useState<string | null>(null);
  const [jsonEmptySubmitError, setJsonEmptySubmitError] = useState<string | null>(null);

  // JSON 模式输入与多服务单选状态
  const [jsonText, setJsonText] = useState('');
  const [selectedMultiKey, setSelectedMultiKey] = useState<string | null>(null);
  const [ignoredKeyNotice, setIgnoredKeyNotice] = useState<string | null>(null);

  const [testBtnState, setTestBtnState] = useState<ButtonState>('idle');
  const [saveBtnState, setSaveBtnState] = useState<ButtonState>('idle');
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const mountedRef = useRef(true);
  const testSeqRef = useRef(0);
  const saveSeqRef = useRef(0);
  const savingRef = useRef(false);
  const testTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearAsyncTimers = useCallback(() => {
    if (testTimerRef.current) {
      clearTimeout(testTimerRef.current);
      testTimerRef.current = null;
    }
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      testSeqRef.current += 1;
      saveSeqRef.current += 1;
      savingRef.current = false;
      clearAsyncTimers();
    };
  }, [clearAsyncTimers]);

  // 判断编辑项是否包含已打码凭据
  const hasRedactedSecrets = useMemo(() => {
    if (!isEdit || !detail) return false;
    return JSON.stringify(detail.definition) !== JSON.stringify(detail.redactedDefinition);
  }, [isEdit, detail]);

  // 拉取已登记令牌以合并客户端选项
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void apiRequest<TokensResponse>('/tokens')
      .then((res) => {
        if (!cancelled) {
          setRegisteredTokens(res.entryTokens || []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setRegisteredTokens([]);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    clearAsyncTimers();
    testSeqRef.current += 1;
    saveSeqRef.current += 1;
    savingRef.current = false;
    setIconPickerOpen(false);
    setConfirmDeleteOpen(false);
    if (!open) return;
    setMode('form');
    setNamePinnedByUser(false);
    setTestResult(null);
    setTestBtnState('idle');
    setSaveBtnState('idle');
    setShowSecrets(false);
    setSecretsEdited(false);
    setJsonEdited(false);
    setSelectedMultiKey(null);
    setIgnoredKeyNotice(null);
    setNameSubmitError(null);
    setCommandSubmitError(null);
    setUrlSubmitError(null);
    setAgentSubmitError(null);
    setJsonEmptySubmitError(null);

    if (detail) {
      const d = detail.definition;
      const vis = deriveAgentVisibilityState(d.agents?.only);
      setScope(detail.scope);
      setName(detail.name);
      setTitle(d.title || '');
      setDescription(d.description || '');
      setIcon(normalizeUpstreamIconValue(d.icon));
      setTransport(d.transport || 'stdio');
      setShare(d.share || '__default__');
      setStartupTimeoutSec(String(d.startupTimeoutSec ?? 3000));
      setEnabled(d.enabled !== false);
      setCommand(d.command || '');
      setCwd(d.cwd || '');
      setArgsText((d.args || []).join('\n'));
      setEnvText(kvToLines(d.env, '='));
      setUrl(d.url || '');
      setHeadersText(kvToLines(d.headers, ': '));
      setAllowCsv((d.tools?.allow || []).join(', '));
      setDenyCsv((d.tools?.deny || []).join(', '));
      setAgentMode(vis.mode);
      setSelectedAgents(vis.items);
      setFormTouched(true);
      setJsonText(serializeUpstreamToJson(detail.name, d));
    } else {
      setScope(defaultScope);
      setName('');
      setTitle('');
      setDescription('');
      setIcon(undefined);
      setTransport('stdio');
      setShare('__default__');
      setStartupTimeoutSec('3000');
      setEnabled(true);
      setCommand('npx');
      setCwd('');
      setArgsText('');
      setEnvText('');
      setUrl('');
      setHeadersText('');
      setAllowCsv('');
      setDenyCsv('');
      setAgentMode('all');
      setSelectedAgents([]);
      setFormTouched(false);
      setJsonText('');
    }
  }, [open, detail, defaultScope, clearAsyncTimers]);

  const envParsed = useMemo(() => parseKvInput(envText), [envText]);
  const headersParsed = useMemo(() => parseKvInput(headersText), [headersText]);
  const activeKvError = transport === 'stdio' ? envParsed.error : headersParsed.error;

  const formattedError = useMemo(
    () => (testResult && !testResult.ok ? formatConnectionError(testResult.error) : null),
    [testResult],
  );

  // 切换可见性模式并清理错误
  const handleSwitchAgentMode = (nextMode: AgentVisibilityMode) => {
    setAgentMode(nextMode);
    setAgentSubmitError(null);
    setFormTouched(true);
  };

  // 切换单个客户端选中状态
  const handleToggleAgent = (clientId: string) => {
    const clean = normalizeVisibilityClientId(clientId);
    if (!clean) return;
    setSelectedAgents((prev) =>
      prev.includes(clean) ? prev.filter((item) => item !== clean) : [...prev, clean],
    );
    setAgentSubmitError(null);
    setFormTouched(true);
  };

  // 构建当前表单对应的上游定义
  const buildDefinition = useCallback((): UpstreamDef => {
    const parseCsv = (s: string) =>
      s
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);

    const agents = buildAgentVisibilityRules({ mode: agentMode, items: selectedAgents });

    const def: UpstreamDef = {
      transport,
      enabled,
      startupTimeoutSec: Number(startupTimeoutSec) || 3000,
      tools: {
        allow: parseCsv(allowCsv),
        deny: parseCsv(denyCsv),
      },
      agents,
    };
    if (title.trim()) def.title = title.trim();
    if (description.trim()) def.description = description.trim();
    const normalizedIcon = normalizeUpstreamIconValue(icon);
    if (normalizedIcon) def.icon = normalizedIcon;
    if (transport === 'stdio' && share !== '__default__') {
      def.share = share as ShareScope;
    }

    if (transport === 'stdio') {
      def.command = command.trim();
      def.args = argsText
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      def.env = envParsed.map;
      if (cwd.trim()) def.cwd = cwd.trim();
    } else {
      def.url = url.trim();
      def.headers = headersParsed.map;
    }
    return def;
  }, [
    transport,
    enabled,
    startupTimeoutSec,
    allowCsv,
    denyCsv,
    agentMode,
    selectedAgents,
    title,
    description,
    icon,
    share,
    command,
    argsText,
    envParsed.map,
    cwd,
    url,
    headersParsed.map,
  ]);

  // 同步表单状态至 JSON 文本
  useEffect(() => {
    if (mode !== 'form') return;
    if (!isEdit && !formTouched) return;
    if (activeKvError) return;
    setJsonText(serializeUpstreamToJson(name, buildDefinition()));
  }, [mode, isEdit, formTouched, activeKvError, name, buildDefinition]);

  // 将解析出的候选配置回填至表单状态
  const applyParsedCandidate = useCallback(
    (item: ParsedServiceCandidate, options?: { keepCurrentName?: boolean }) => {
      const d: UpstreamFormDraft = item.draft;
      const keepCurrentName =
        options?.keepCurrentName ?? (namePinnedByUser && Boolean(name.trim()));
      if (!isEdit) {
        const extractedName = resolveCandidateServiceName(item);
        if (!keepCurrentName && extractedName) {
          setName(extractedName);
          setNameSubmitError(null);
        }
        setIgnoredKeyNotice(null);
      } else if (
        detail &&
        item.rawName &&
        item.rawName.trim().toLowerCase() !== detail.name.toLowerCase()
      ) {
        setIgnoredKeyNotice(
          `编辑模式下主键保持 "${detail.name}" 不变，已忽略 JSON 中的键名 "${item.rawName}"`,
        );
      } else {
        setIgnoredKeyNotice(null);
      }

      const vis = deriveAgentVisibilityState(d.agentsOnly);
      setTitle(d.title);
      setDescription(d.description);
      setIcon(normalizeUpstreamIconValue(d.icon));
      setTransport(d.transport);
      setShare(d.share);
      setStartupTimeoutSec(d.startupTimeoutSec);
      setEnabled(d.enabled);
      setCommand(d.command);
      setCwd(d.cwd);
      setArgsText(d.argsText);
      setEnvText(d.envText);
      setUrl(d.url);
      setHeadersText(d.headersText);
      setAllowCsv(d.allowCsv);
      setDenyCsv(d.denyCsv);
      setAgentMode(vis.mode);
      setSelectedAgents(vis.items);
      setCommandSubmitError(null);
      setUrlSubmitError(null);
      setAgentSubmitError(null);
      setFormTouched(true);
      if (isEdit && detail) {
        const initialEnv = kvToLines(detail.definition.env, '=');
        const initialHeaders = kvToLines(detail.definition.headers, ': ');
        if (d.envText !== initialEnv || d.headersText !== initialHeaders) {
          setSecretsEdited(true);
        }
      }
    },
    [isEdit, detail, namePinnedByUser, name],
  );

  const jsonAnalysis = useMemo(
    () => parseSingleUpstreamJson(jsonText, selectedMultiKey),
    [jsonText, selectedMultiKey],
  );

  // 处理模式切换并同步内容
  const handleSwitchMode = (nextMode: ConfigMode) => {
    if (nextMode === mode) return;
    setJsonEmptySubmitError(null);
    if (nextMode === 'json') {
      if (isEdit || formTouched) {
        setJsonText(serializeUpstreamToJson(name, buildDefinition()));
      }
      setSelectedMultiKey(null);
      setIgnoredKeyNotice(null);
    } else if (jsonAnalysis.kind === 'multi' && jsonAnalysis.selected) {
      // 切回表单前收敛为已点选的单服务 JSON
      setSelectedMultiKey(null);
    }
    setMode(nextMode);
  };

  // 处理 JSON 编辑区变更并实时同步表单
  const handleJsonInputChange = (nextRaw: string) => {
    setJsonText(nextRaw);
    if (isEdit) {
      setJsonEdited(true);
    }
    setJsonEmptySubmitError(null);
    const res = parseSingleUpstreamJson(nextRaw, selectedMultiKey);
    if (res.kind === 'single') {
      if (selectedMultiKey !== null) setSelectedMultiKey(null);
      if (!res.item.fieldError) {
        applyParsedCandidate(res.item);
      }
    } else if (res.kind === 'multi') {
      if (selectedMultiKey && !res.candidates.includes(selectedMultiKey)) {
        setSelectedMultiKey(null);
      } else if (res.selected && !res.selected.fieldError) {
        applyParsedCandidate(res.selected);
      }
    } else {
      setIgnoredKeyNotice(null);
    }
  };

  // 拦截 JSON 粘贴并格式化同步
  const handleJsonPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData.getData('text').replace(/\r\n?/g, '\n');
    if (!pasted) return;
    e.preventDefault();

    const target = e.currentTarget;
    const currentValue = target.value;
    const start = target.selectionStart ?? currentValue.length;
    const end = target.selectionEnd ?? currentValue.length;
    const nextRaw = `${currentValue.slice(0, start)}${pasted}${currentValue.slice(end)}`;
    const overrideName =
      isEdit && detail ? detail.name : namePinnedByUser && name.trim() ? name.trim() : null;
    const res = formatUpstreamJsonOnPaste(nextRaw, {
      overrideName,
      selectedCandidate: selectedMultiKey,
    });

    setJsonText(res.text);
    if (isEdit) {
      setJsonEdited(true);
    }
    setJsonEmptySubmitError(null);

    if (!res.formatted) {
      const caret = start + pasted.length;
      requestAnimationFrame(() => {
        if (document.activeElement === target) {
          target.setSelectionRange(caret, caret);
        }
      });
    }

    if (res.parsed.kind === 'single') {
      if (selectedMultiKey !== null) setSelectedMultiKey(null);
      if (!res.parsed.item.fieldError) {
        applyParsedCandidate(res.parsed.item, { keepCurrentName: Boolean(overrideName) });
      }
    } else if (res.parsed.kind === 'multi') {
      if (selectedMultiKey && !res.parsed.candidates.includes(selectedMultiKey)) {
        setSelectedMultiKey(null);
      } else if (res.parsed.selected && !res.parsed.selected.fieldError) {
        applyParsedCandidate(res.parsed.selected, { keepCurrentName: Boolean(overrideName) });
      }
    } else {
      setIgnoredKeyNotice(null);
    }
  };

  // 点选导入单个目标服务
  const handleSelectMultiCandidate = (candidateKey: string) => {
    setSelectedMultiKey(candidateKey);
    if (isEdit) {
      setJsonEdited(true);
    }
    setJsonEmptySubmitError(null);
    const res = parseSingleUpstreamJson(jsonText, candidateKey);
    if (res.kind === 'multi' && res.selected && !res.selected.fieldError) {
      applyParsedCandidate(res.selected);
    }
  };

  const isJsonLockedOriginal = isEdit && hasRedactedSecrets && !showSecrets && !jsonEdited;

  // 汇总 JSON 模式下的阻断性行内错误
  const jsonBlockingError = useMemo((): string | null => {
    if (mode !== 'json') return null;
    if (isJsonLockedOriginal) {
      return null;
    }
    if (jsonAnalysis.kind === 'empty') {
      return null;
    }
    if (jsonAnalysis.kind === 'error') {
      return jsonAnalysis.error;
    }
    if (jsonAnalysis.kind === 'multi') {
      if (!jsonAnalysis.selected) {
        return '本抽屉仅配置单个 MCP 服务，请从上方点选 1 个服务导入后再继续';
      }
      if (jsonAnalysis.selected.fieldError) {
        return jsonAnalysis.selected.fieldError;
      }
      return null;
    }
    return jsonAnalysis.item.fieldError;
  }, [mode, isJsonLockedOriginal, jsonAnalysis]);

  const nameValidationError = useMemo(() => {
    if (isEdit) return null;
    if (!name.trim()) return null;
    return validateUpstreamSlug(name);
  }, [isEdit, name]);

  const effectiveNameError = isEdit ? null : nameValidationError || nameSubmitError;
  const effectiveUrlError =
    transport !== 'stdio' ? (url.trim() ? validateRemoteUrl(url) : urlSubmitError) : null;
  const effectiveJsonError = jsonBlockingError || jsonEmptySubmitError;

  // 提交或测试前统一校验当前模式状态
  const resolveSubmissionPayload = (): {
    cleanName: string;
    definition: UpstreamDef;
  } | null => {
    let hasError = false;

    if (mode === 'json' && !isJsonLockedOriginal) {
      if (jsonAnalysis.kind === 'empty') {
        setJsonEmptySubmitError('请先填写或粘贴 MCP 服务 JSON 配置');
        hasError = true;
      } else if (jsonBlockingError) {
        hasError = true;
      }
    }

    const effectiveName = isEdit && detail ? detail.name : name.trim();
    const slugErr = isEdit ? null : validateUpstreamSlug(effectiveName);
    if (slugErr) {
      setNameSubmitError(slugErr);
      hasError = true;
    }

    if (mode === 'form') {
      if (transport === 'stdio' && !command.trim()) {
        setCommandSubmitError('请填写启动命令');
        hasError = true;
      }
      if (transport !== 'stdio') {
        const uErr = validateRemoteUrl(url);
        if (uErr) {
          setUrlSubmitError(uErr);
          hasError = true;
        }
      }
      const agentErr = validateAgentVisibilityState({
        mode: agentMode,
        items: selectedAgents,
      });
      if (agentErr) {
        setAgentSubmitError(agentErr);
        hasError = true;
      }
    }

    if (activeKvError) {
      hasError = true;
    }

    if (hasError) {
      return null;
    }

    return {
      cleanName: effectiveName,
      definition: buildDefinition(),
    };
  };

  const currentDraft = useMemo(() => buildDefinition(), [buildDefinition]);

  const redactedPreview = useMemo(() => {
    if (!isEdit || !detail) return null;
    return resolveRedactedUpstreamJsonPreview({
      name: detail.name,
      original: detail.definition,
      originalRedacted: detail.redactedDefinition,
      draft: currentDraft,
      forceDraft: jsonEdited || secretsEdited || Boolean(activeKvError),
    });
  }, [isEdit, detail, currentDraft, jsonEdited, secretsEdited, activeKvError]);

  const handleTestConnection = async () => {
    const resolved = resolveSubmissionPayload();
    if (!resolved) return;
    const effectiveScope = isEdit && detail ? detail.scope : scope;
    const seq = ++testSeqRef.current;

    if (testTimerRef.current) {
      clearTimeout(testTimerRef.current);
      testTimerRef.current = null;
    }

    setTestBtnState('loading');
    setTestResult(null);
    try {
      const res = await apiRequest<TestConnectionResult>('/upstreams/test', {
        method: 'POST',
        body: JSON.stringify({
          scope: effectiveScope,
          name: resolved.cleanName,
          definition: resolved.definition,
        }),
      });
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestResult(res);
      if (res.ok) {
        setTestBtnState('success');
        appToast.success(
          `握手成功 (${formatDuration(res.durationMs)})`,
          `已探测 ${res.tools.length} 项工具`,
        );
      } else {
        setTestBtnState('error');
        const info = formatConnectionError(res.error);
        appToast.error('连接测试失败', info.summary);
      }
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== testSeqRef.current) return;
      setTestBtnState('error');
      appToast.error('测试请求异常', getErrorMessage(err));
    } finally {
      if (mountedRef.current && seq === testSeqRef.current) {
        testTimerRef.current = setTimeout(() => {
          testTimerRef.current = null;
          if (!mountedRef.current || seq !== testSeqRef.current) return;
          setTestBtnState('idle');
        }, 2000);
      }
    }
  };

  const handleSave = async () => {
    if (savingRef.current || saveBtnState === 'loading' || saveBtnState === 'success') return;
    const resolved = resolveSubmissionPayload();
    if (!resolved) return;
    const effectiveScope = isEdit && detail ? detail.scope : scope;
    const seq = ++saveSeqRef.current;

    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }

    savingRef.current = true;
    setSaveBtnState('loading');
    try {
      const { cleanName, definition } = resolved;
      let res: { ok: boolean; revision: string; autoProbing: boolean };
      if (isEdit && detail) {
        res = await apiRequest(
          `/upstreams/${encodeURIComponent(effectiveScope)}/${encodeURIComponent(cleanName)}`,
          {
            method: 'PUT',
            body: JSON.stringify({
              revision: detail.revision,
              definition,
            }),
          },
        );
      } else {
        res = await apiRequest('/upstreams', {
          method: 'POST',
          body: JSON.stringify({
            scope: effectiveScope,
            name: cleanName,
            definition,
          }),
        });
      }
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      const autoProbing = res.autoProbing;
      setSaveBtnState('success');
      if (autoProbing) {
        appToast.success('已保存，正在后台探测工具目录…');
      } else {
        appToast.success('配置已保存');
      }
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        savingRef.current = false;
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        onOpenChange(false);
        onSaved({ scope: effectiveScope, name: cleanName, autoProbing });
      }, 260);
    } catch (err: unknown) {
      if (!mountedRef.current || seq !== saveSeqRef.current) return;
      savingRef.current = false;
      setSaveBtnState('error');
      appToast.error('保存失败', getErrorMessage(err));
      saveTimerRef.current = setTimeout(() => {
        saveTimerRef.current = null;
        if (!mountedRef.current || seq !== saveSeqRef.current) return;
        setSaveBtnState('idle');
      }, 1800);
    }
  };

  const handleDelete = async () => {
    if (!detail || deleting) return;
    setDeleting(true);
    try {
      await apiRequest(
        `/upstreams/${encodeURIComponent(detail.scope)}/${encodeURIComponent(detail.name)}?revision=${encodeURIComponent(detail.revision)}`,
        { method: 'DELETE' },
      );
      if (!mountedRef.current) return;
      appToast.success(`已删除服务 ${detail.name}`);
      setConfirmDeleteOpen(false);
      onOpenChange(false);
      onSaved();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      appToast.error('删除失败', getErrorMessage(err));
    } finally {
      if (mountedRef.current) {
        setDeleting(false);
      }
    }
  };

  const isSubmitDisabledByJson =
    mode === 'json' && !isJsonLockedOriginal && Boolean(jsonBlockingError);

  // 更新服务图标并在 JSON 模式下反向同步文本
  const handleSelectIcon = (nextIcon: string | undefined) => {
    setIcon(nextIcon);
    setFormTouched(true);
    setIconPickerOpen(false);
    if (mode === 'json' && jsonText.trim()) {
      const synced = syncServiceIconInJson(
        jsonText,
        normalizeUpstreamIconValue(nextIcon),
        selectedMultiKey,
      );
      if (synced !== jsonText) {
        setJsonText(synced);
        if (isEdit) {
          setJsonEdited(true);
        }
      }
    }
  };

  return (
    <>
      <AppDrawer
        open={open}
        onOpenChange={onOpenChange}
        side="right"
        ariaLabel={isEdit ? `编辑服务 ${detail?.name}` : '添加 MCP 服务'}
        labels={{ close: '关闭' }}
        className="w-[min(500px,calc(100%-24px))]"
      >
        {/* 抽屉头部与双模式切换 */}
        <div className="shrink-0 border-b border-border px-5 py-3.5 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <UpstreamIconButton
                ref={iconButtonRef}
                icon={icon}
                size="lg"
                placeholderWhenEmpty
                active={iconPickerOpen}
                tooltipDisabled={iconPickerOpen}
                ariaExpanded={iconPickerOpen}
                ariaHaspopup="dialog"
                onClick={() => setIconPickerOpen((prev) => !prev)}
              />
              <h2 className="truncate text-[0.90625rem] font-semibold text-foreground">
                {isEdit ? `${detail?.definition.title || detail?.name}` : '添加 MCP 服务'}
              </h2>
              {isEdit && detail && (
                <Badge variant="secondary">
                  {detail.scope === 'global' ? '全局' : detail.scope}
                </Badge>
              )}
            </div>
            <button
              type="button"
              aria-label="关闭"
              onClick={() => onOpenChange(false)}
              className="grid size-7 shrink-0 place-items-center rounded-[7px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
            >
              <X className="size-4" />
            </button>
          </div>

          <div
            role="tablist"
            aria-label="MCP 配置模式"
            className="grid grid-cols-2 gap-1 rounded-[8px] border border-border bg-card-subtle p-0.5"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'form'}
              onClick={() => handleSwitchMode('form')}
              className={cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-[6px] px-3 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                mode === 'form'
                  ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                  : 'text-ink-2 hover:text-foreground',
              )}
            >
              <span>表单配置</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'json'}
              onClick={() => handleSwitchMode('json')}
              className={cn(
                'flex h-7 items-center justify-center gap-1.5 rounded-[6px] px-3 text-[0.75rem] font-medium transition-colors cursor-pointer select-none',
                mode === 'json'
                  ? 'bg-card text-foreground shadow-[var(--nav-shadow)]'
                  : 'text-ink-2 hover:text-foreground',
              )}
            >
              <span className="font-mono text-[0.6875rem] opacity-80">{'{ }'}</span>
              <span>JSON 配置</span>
            </button>
          </div>
        </div>

        {/* 主体内容滚动区 */}
        <div
          className="min-w-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-5 pt-4 pb-6"
          data-drawer-no-drag
        >
          {/* 顶部作用域与名称主键栏 */}
          <div className="grid grid-cols-2 gap-3">
            <div className="min-w-0 space-y-1.5">
              <FieldLabel
                label="作用域"
                tip="全局始终可见；项目级通过默认 /gateway 按目录自动挂载或经独立入口暴露"
              />
              <Select
                value={scope}
                onValueChange={(v) => {
                  setScope(v);
                  setFormTouched(true);
                }}
                disabled={isEdit}
              >
                <SelectTrigger className="h-8 rounded-[8px] px-2.5 text-[0.78125rem]">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="global">全局</SelectItem>
                  {projects.map((p) => (
                    <SelectItem key={p} value={p}>
                      {p}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="min-w-0 space-y-1.5">
              <FieldLabel
                label="服务名称"
                required={!isEdit && mode === 'form'}
                tip={
                  mode === 'json' && !isEdit
                    ? '工具名前缀（名称__工具名），限小写字母、数字和连字符（1–16 字符）；留空时优先读取 JSON 中的服务名称'
                    : '工具名前缀（名称__工具名），限小写字母、数字和连字符（1–16 字符）'
                }
              />
              <Input
                value={name}
                error={Boolean(effectiveNameError)}
                onChange={(e) => {
                  const next = e.target.value;
                  setName(next);
                  setNamePinnedByUser(next.trim().length > 0);
                  setNameSubmitError(null);
                  setFormTouched(true);
                  if (mode === 'json' && jsonText.trim()) {
                    const synced = syncServiceNameInJson(jsonText, next);
                    if (synced !== jsonText) {
                      setJsonText(synced);
                    }
                  }
                }}
                disabled={isEdit}
                placeholder="github"
                className="font-mono"
              />
              <FieldError message={effectiveNameError} />
            </div>
          </div>

          {mode === 'form' ? (
            <>
              <div className="grid grid-cols-2 gap-3">
                <div className="min-w-0 space-y-1.5">
                  <FieldLabel label="显示名称" />
                  <Input
                    value={title}
                    onChange={(e) => {
                      setTitle(e.target.value);
                      setFormTouched(true);
                    }}
                    placeholder="可选"
                  />
                </div>

                <div className="min-w-0 space-y-1.5">
                  <FieldLabel
                    label="传输协议"
                    tip="STDIO 本机进程 · HTTP 远程流式 · SSE 旧版推送"
                  />
                  <Select
                    value={transport}
                    onValueChange={(v) => {
                      setTransport(v as TransportKind);
                      setCommandSubmitError(null);
                      setUrlSubmitError(null);
                      setFormTouched(true);
                    }}
                  >
                    <SelectTrigger className="h-8 rounded-[8px] px-2.5 text-[0.78125rem]">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="stdio">STDIO</SelectItem>
                      <SelectItem value="http">HTTP (Streamable)</SelectItem>
                      <SelectItem value="sse">SSE</SelectItem>
                    </SelectContent>
                  </Select>
                </div>

                {transport === 'stdio' && (
                  <div className="min-w-0 space-y-1.5">
                    <FieldLabel label="复用范围" tip="自动 / 按会话独占 / 按项目复用 / 全局共享" />
                    <Select
                      value={share}
                      onValueChange={(v) => {
                        setShare(v);
                        setFormTouched(true);
                      }}
                    >
                      <SelectTrigger className="h-8 rounded-[8px] px-2.5 text-[0.78125rem]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="__default__">自动</SelectItem>
                        <SelectItem value="session">按会话独占</SelectItem>
                        <SelectItem value="project">按项目复用</SelectItem>
                        <SelectItem value="global">全局共享</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}

                <div
                  className={
                    transport === 'stdio' ? 'min-w-0 space-y-1.5' : 'col-span-2 min-w-0 space-y-1.5'
                  }
                >
                  <FieldLabel label="超时（秒）" tip="子进程启动或 MCP 握手的最长等待秒数" />
                  <div className="flex items-center gap-3">
                    <Input
                      type="number"
                      value={startupTimeoutSec}
                      onChange={(e) => {
                        setStartupTimeoutSec(e.target.value);
                        setFormTouched(true);
                      }}
                      placeholder="3000"
                      className="w-24 tabular-nums"
                    />
                    <div className="flex items-center gap-1.5 text-[0.75rem] select-none">
                      <DesktopSwitch
                        checked={enabled}
                        onCheckedChange={(v) => {
                          setEnabled(v);
                          setFormTouched(true);
                        }}
                        ariaLabel="切换服务启用状态"
                      />
                      <span className="text-foreground">{enabled ? '已启用' : '已停用'}</span>
                    </div>
                  </div>
                </div>

                <div className="col-span-2 min-w-0 space-y-1.5">
                  <FieldLabel
                    label="用途说明"
                    tip="选填：简述该服务核心能力，自动项目路由将优先采用此说明引导模型按需挂载"
                  />
                  <Input
                    value={description}
                    onChange={(e) => {
                      setDescription(e.target.value);
                      setFormTouched(true);
                    }}
                    placeholder="选填：一句话说明该服务用途，自动路由将优先展示给模型"
                  />
                </div>
              </div>

              {transport === 'stdio' ? (
                <div className="min-w-0 space-y-3 rounded-[10px] border border-border bg-card-subtle p-3.5">
                  <div className="grid grid-cols-2 items-start gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel label="命令" required />
                      <Input
                        value={command}
                        error={Boolean(commandSubmitError)}
                        onChange={(e) => {
                          setCommand(e.target.value);
                          setCommandSubmitError(null);
                          setFormTouched(true);
                        }}
                        placeholder="npx"
                        className="bg-card font-mono"
                      />
                      <FieldError message={commandSubmitError} />
                    </div>
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label="工作目录"
                        tip="子进程目录，支持 ${projectRoot} 与 ${project}"
                      />
                      <Input
                        value={cwd}
                        onChange={(e) => {
                          setCwd(e.target.value);
                          setFormTouched(true);
                        }}
                        placeholder="${projectRoot}"
                        className="bg-card font-mono"
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <FieldLabel label="参数" />
                    <Textarea
                      rows={3}
                      value={argsText}
                      onChange={(e) => {
                        setArgsText(e.target.value);
                        setFormTouched(true);
                      }}
                      placeholder={'-y\n@modelcontextprotocol/server-github'}
                      className="bg-card font-mono"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <FieldLabel
                          label="环境变量"
                          tip="支持 Key=Value、Key: Value 或 JSON，可用 ${env:变量}"
                        />
                        {!envParsed.error && envParsed.count > 0 ? (
                          <span className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] tabular-nums text-ink-2">
                            已识别 {envParsed.count} 项
                          </span>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setShowSecrets((v) => !v)}
                      >
                        {showSecrets ? (
                          <EyeSlash className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                        {showSecrets ? '遮罩' : '明文'}
                      </Button>
                    </div>
                    {showSecrets || !isEdit ? (
                      <>
                        <Textarea
                          rows={3}
                          value={envText}
                          error={Boolean(envParsed.error)}
                          onChange={(e) => {
                            setEnvText(e.target.value);
                            if (isEdit) {
                              setSecretsEdited(true);
                            }
                            setFormTouched(true);
                          }}
                          // biome-ignore lint/suspicious/noTemplateCurlyInString: 向用户展示环境变量引用语法示例
                          placeholder={'API_KEY=${env:MY_API_KEY}\n或粘贴 JSON 对象'}
                          className="bg-card font-mono"
                        />
                        <FieldError message={envParsed.error} />
                      </>
                    ) : secretsEdited ? (
                      <div className="space-y-1.5">
                        {envParsed.error ? (
                          <>
                            <div className="rounded-[8px] border border-destructive/40 bg-card px-3 py-2 text-[0.71875rem] text-ink-3">
                              当前已修改草稿存在格式错误，请点击右上角「明文」修正后再保存。
                            </div>
                            <FieldError message={envParsed.error} />
                          </>
                        ) : (
                          <>
                            <div className="break-all rounded-[8px] border border-border bg-card px-3 py-2 font-mono text-[0.71875rem] text-ink-3 whitespace-pre-wrap">
                              {kvToLines(redactSecretMap(envParsed.map), '=') || '(未配置)'}
                            </div>
                            <p className="text-[0.6875rem] text-ink-3">
                              当前展示已修改草稿的遮罩预览，保存时将提交最新修改内容。
                            </p>
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="break-all rounded-[8px] border border-border bg-card px-3 py-2 font-mono text-[0.71875rem] text-ink-3 whitespace-pre-wrap">
                        {kvToLines(detail?.redactedDefinition?.env, '=') || '(未配置)'}
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <div className="min-w-0 space-y-3 rounded-[10px] border border-border bg-card-subtle p-3.5">
                  <div className="space-y-1.5">
                    <FieldLabel label="URL" required />
                    <Input
                      value={url}
                      error={Boolean(effectiveUrlError)}
                      onChange={(e) => {
                        setUrl(e.target.value);
                        setUrlSubmitError(null);
                        setFormTouched(true);
                      }}
                      placeholder="https://example.com/mcp"
                      className="bg-card font-mono"
                    />
                    <FieldError message={effectiveUrlError} />
                  </div>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <FieldLabel
                          label="HTTP Headers"
                          tip="支持 Key=Value、Key: Value 或 JSON，可用 ${env:变量}"
                        />
                        {!headersParsed.error && headersParsed.count > 0 ? (
                          <span className="shrink-0 rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] tabular-nums text-ink-2">
                            已识别 {headersParsed.count} 项
                          </span>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setShowSecrets((v) => !v)}
                      >
                        {showSecrets ? (
                          <EyeSlash className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                        {showSecrets ? '遮罩' : '明文'}
                      </Button>
                    </div>
                    {showSecrets || !isEdit ? (
                      <>
                        <Textarea
                          rows={3}
                          value={headersText}
                          error={Boolean(headersParsed.error)}
                          onChange={(e) => {
                            setHeadersText(e.target.value);
                            if (isEdit) {
                              setSecretsEdited(true);
                            }
                            setFormTouched(true);
                          }}
                          placeholder={'X-API-Key: your-key\n或粘贴 JSON：{ "X-API-Key": "..." }'}
                          className="bg-card font-mono"
                        />
                        <FieldError message={headersParsed.error} />
                      </>
                    ) : secretsEdited ? (
                      <div className="space-y-1.5">
                        {headersParsed.error ? (
                          <>
                            <div className="rounded-[8px] border border-destructive/40 bg-card px-3 py-2 text-[0.71875rem] text-ink-3">
                              当前已修改草稿存在格式错误，请点击右上角「明文」修正后再保存。
                            </div>
                            <FieldError message={headersParsed.error} />
                          </>
                        ) : (
                          <>
                            <div className="break-all rounded-[8px] border border-border bg-card px-3 py-2 font-mono text-[0.71875rem] text-ink-3 whitespace-pre-wrap">
                              {kvToLines(redactSecretMap(headersParsed.map), ': ') || '(未配置)'}
                            </div>
                            <p className="text-[0.6875rem] text-ink-3">
                              当前展示已修改草稿的遮罩预览，保存时将提交最新修改内容。
                            </p>
                          </>
                        )}
                      </div>
                    ) : (
                      <div className="break-all rounded-[8px] border border-border bg-card px-3 py-2 font-mono text-[0.71875rem] text-ink-3 whitespace-pre-wrap">
                        {kvToLines(detail?.redactedDefinition?.headers, ': ') || '(未配置)'}
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3 rounded-[10px] border border-border bg-card-subtle/60 p-3.5">
                <div className="min-w-0 space-y-1.5">
                  <FieldLabel
                    label="工具白名单"
                    tip="支持通配符 *，留空放行全部；黑名单优先于白名单"
                  />
                  <Input
                    value={allowCsv}
                    onChange={(e) => {
                      setAllowCsv(e.target.value);
                      setFormTouched(true);
                    }}
                    placeholder="留空放行全部"
                    className="bg-card font-mono"
                  />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <FieldLabel
                    label="工具黑名单"
                    tip="支持通配符 *，留空放行全部；黑名单优先于白名单"
                  />
                  <Input
                    value={denyCsv}
                    onChange={(e) => {
                      setDenyCsv(e.target.value);
                      setFormTouched(true);
                    }}
                    placeholder="drop_*, delete_*"
                    className="bg-card font-mono"
                  />
                </div>
              </div>

              {/* 客户端可见性规则 */}
              <div className="min-w-0 space-y-3 rounded-[10px] border border-border bg-card-subtle/60 p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <FieldLabel
                    label="客户端可见性"
                    tip="按客户端身份隔离工具目录与调用；身份优先级：令牌绑定客户端 > 令牌名称 > 握手 clientInfo"
                  />
                  {agentMode === 'only' && selectedAgents.length > 0 && (
                    <span className="rounded-[6px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2">
                      已选 {selectedAgents.length} 项
                    </span>
                  )}
                </div>

                <UpstreamVisibilityEditor
                  mode={agentMode}
                  selectedAgents={selectedAgents}
                  registeredTokens={registeredTokens}
                  isDark={isDark}
                  error={agentSubmitError}
                  onModeChange={handleSwitchAgentMode}
                  onToggleAgent={handleToggleAgent}
                />
              </div>
            </>
          ) : (
            <div className="min-w-0 space-y-3">
              {/* 多服务 JSON 严格单选导入提示 */}
              {jsonAnalysis.kind === 'multi' && (
                <div className="space-y-2 rounded-[9px] border border-amber-500/30 bg-amber-500/8 p-3 text-[0.75rem]">
                  <div className="flex items-start gap-2 text-amber-800 dark:text-amber-200">
                    <WarningCircle
                      weight="fill"
                      className="mt-0.5 size-4 shrink-0 text-amber-500"
                    />
                    <span>
                      本抽屉仅配置单个 MCP 服务（检测到 {jsonAnalysis.candidates.length}{' '}
                      个服务）。请点选其中 1 个服务导入到当前配置：
                    </span>
                  </div>
                  <div
                    role="radiogroup"
                    aria-label="选择要导入的单个服务"
                    className="flex flex-wrap items-center gap-1.5 pt-0.5"
                  >
                    {jsonAnalysis.candidates.map((cand) => {
                      const active = selectedMultiKey === cand;
                      return (
                        <button
                          key={cand}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={() => handleSelectMultiCandidate(cand)}
                          className={cn(
                            'inline-flex items-center gap-1.5 rounded-[6px] border px-2.5 py-1 font-mono text-[0.71875rem] font-medium transition-colors cursor-pointer',
                            active
                              ? 'border-primary bg-primary text-primary-foreground shadow-xs'
                              : 'border-border-strong bg-card text-foreground hover:bg-surface-hover',
                          )}
                        >
                          <span>{cand}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {ignoredKeyNotice && (
                <div className="rounded-[8px] border border-border bg-card-subtle px-3 py-2 text-[0.71875rem] text-ink-2">
                  {ignoredKeyNotice}
                </div>
              )}

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <FieldLabel
                    label="JSON"
                    required={!isJsonLockedOriginal}
                    tip="兼容 mcpServers 包裹对象、带名对象及裸 command/url 对象；修改与表单实时同步"
                  />
                  <div className="flex items-center gap-1.5">
                    {isEdit && hasRedactedSecrets && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        onClick={() => setShowSecrets((v) => !v)}
                        className="h-6 rounded-[6px] px-2 text-[0.6875rem]"
                      >
                        {showSecrets ? (
                          <EyeSlash className="size-3.5" />
                        ) : (
                          <Eye className="size-3.5" />
                        )}
                        {showSecrets ? '遮罩凭据' : '显示明文并编辑'}
                      </Button>
                    )}
                    {(!isEdit || !hasRedactedSecrets || showSecrets) &&
                      (jsonAnalysis.kind === 'single' ||
                        (jsonAnalysis.kind === 'multi' && jsonAnalysis.selected)) &&
                      !jsonBlockingError && (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => {
                            setSelectedMultiKey(null);
                            setJsonText(serializeUpstreamToJson(name, buildDefinition()));
                            if (isEdit) {
                              setJsonEdited(true);
                            }
                          }}
                          className="h-6 rounded-[6px] px-2 text-[0.6875rem]"
                        >
                          <Code className="size-3" />
                          格式化为单服务标准 JSON
                        </Button>
                      )}
                  </div>
                </div>

                {isEdit && detail && hasRedactedSecrets && !showSecrets && redactedPreview ? (
                  <div className="space-y-2">
                    {redactedPreview.changed ? (
                      (jsonEdited && (jsonBlockingError || jsonAnalysis.kind === 'empty')) ||
                      activeKvError ? (
                        <div className="rounded-[8px] border border-destructive/40 bg-card-subtle px-3 py-4 text-[0.75rem] leading-relaxed text-ink-2">
                          当前已修改的配置草稿尚未通过校验，请点击右上角「显示明文并编辑」查看并修正。
                        </div>
                      ) : (
                        <>
                          <pre className="min-h-[16rem] w-full overflow-x-auto rounded-[8px] border border-border bg-card-subtle p-3 font-mono text-[0.75rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-all">
                            {redactedPreview.json}
                          </pre>
                          <p className="text-[0.6875rem] text-ink-3">
                            当前展示已修改草稿的脱敏预览，保存时将提交最新修改内容；如需继续编辑，请点击右上角「显示明文并编辑」。
                          </p>
                        </>
                      )
                    ) : (
                      <>
                        <pre className="min-h-[16rem] w-full overflow-x-auto rounded-[8px] border border-border bg-card-subtle p-3 font-mono text-[0.75rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-all">
                          {redactedPreview.json}
                        </pre>
                        <p className="text-[0.6875rem] text-ink-3">
                          当前凭据已脱敏展示；如需在 JSON
                          模式下修改配置，请先点击右上角「显示明文并编辑」。
                        </p>
                      </>
                    )}
                  </div>
                ) : (
                  <Textarea
                    rows={14}
                    spellCheck={false}
                    value={jsonText}
                    error={Boolean(effectiveJsonError)}
                    onChange={(e) => handleJsonInputChange(e.target.value)}
                    onPaste={handleJsonPaste}
                    placeholder={UPSTREAM_JSON_PLACEHOLDER}
                    className="min-h-[17.5rem] resize-y rounded-[8px] bg-card font-mono text-[0.75rem] leading-relaxed"
                  />
                )}

                {effectiveJsonError ? (
                  <FieldError message={effectiveJsonError} />
                ) : (
                  jsonText.trim() !== '' &&
                  (!isEdit || !hasRedactedSecrets || showSecrets) && (
                    <p className="text-[0.6875rem] text-ink-3">
                      已识别为{' '}
                      <span className="font-mono font-medium text-foreground">
                        {transport.toUpperCase()}
                      </span>{' '}
                      服务，可直接点击下方「测试连接」或「保存配置」。
                    </p>
                  )
                )}
              </div>
            </div>
          )}

          {testResult && (
            <div
              className={`min-w-0 max-w-full overflow-hidden rounded-[9px] border p-3 text-[0.75rem] ${
                testResult.ok
                  ? 'border-emerald-500/25 bg-emerald-500/8 text-emerald-800 dark:text-emerald-200'
                  : 'border-red-500/25 bg-red-500/8 text-red-800 dark:text-red-200'
              }`}
            >
              <div className="flex min-w-0 items-start gap-2 font-semibold">
                {testResult.ok ? (
                  <>
                    <CheckCircle
                      weight="fill"
                      className="mt-0.5 size-4 shrink-0 text-emerald-500"
                    />
                    <span className="min-w-0 flex-1 break-words">
                      连接通过 ·{' '}
                      <span
                        title={formatDurationExactMs(testResult.durationMs)}
                        className="tabular-nums"
                      >
                        {formatDuration(testResult.durationMs)}
                      </span>{' '}
                      · {testResult.tools.length} 项工具
                    </span>
                  </>
                ) : (
                  <>
                    <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0 text-red-500" />
                    <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                      {formattedError?.summary || '连接失败'} ·{' '}
                      <span
                        title={formatDurationExactMs(testResult.durationMs)}
                        className="tabular-nums"
                      >
                        {formatDuration(testResult.durationMs)}
                      </span>
                    </span>
                  </>
                )}
              </div>
              {formattedError?.detail && (
                <div className="mt-2 max-h-28 overflow-y-auto overflow-x-hidden rounded-[7px] border border-red-500/20 bg-card/75 px-2.5 pt-1.5 pb-2.5 font-mono text-[0.6875rem] leading-relaxed text-red-800/90 dark:text-red-200/90 break-all [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {formattedError.detail}
                </div>
              )}
              {testResult.stderrTail?.length > 0 && (
                <pre className="mt-2 max-h-36 max-w-full overflow-y-auto overflow-x-hidden rounded-[7px] border border-border bg-card px-2 pt-2 pb-3 font-mono text-[0.6875rem] text-foreground break-all [overflow-wrap:anywhere] whitespace-pre-wrap">
                  {testResult.stderrTail.join('\n')}
                </pre>
              )}
            </div>
          )}
        </div>

        {/* 底部操作栏 */}
        <div className="flex items-center justify-between gap-2 border-t border-border bg-card-subtle px-5 py-3 shrink-0">
          <div>
            {isEdit && (
              <Button variant="destructive" size="sm" onClick={() => setConfirmDeleteOpen(true)}>
                <Trash className="size-3.5" />
                删除服务
              </Button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <StatefulButton
              variant="outline"
              size="sm"
              disabled={isSubmitDisabledByJson}
              state={testBtnState}
              loadingText="测试中"
              successText="连接通过"
              errorText="连接失败"
              icon={<Lightning weight="regular" className="size-3.5" />}
              onClick={() => void handleTestConnection()}
            >
              测试连接
            </StatefulButton>
            <StatefulButton
              variant="primary"
              size="sm"
              disabled={isSubmitDisabledByJson}
              state={saveBtnState}
              loadingText="保存中"
              successText="已保存"
              errorText="保存失败"
              onClick={() => void handleSave()}
              className="px-3.5"
            >
              保存配置
            </StatefulButton>
          </div>
        </div>
      </AppDrawer>

      {/* 锚定于抽屉左上角图标按钮的轻量图标选择浮层 */}
      <IconPickerPopover
        open={open && iconPickerOpen}
        onOpenChange={setIconPickerOpen}
        anchorRef={iconButtonRef}
        value={icon}
        allowEmpty
        onSelect={handleSelectIcon}
      />

      {/* 删除二次确认弹窗 */}
      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={`确认删除 ${detail?.name}`}
        description="删除后将停止运行中的实例，旧配置自动备份。"
        confirmText="确认删除"
        busyText="删除中…"
        busy={deleting}
        onConfirm={handleDelete}
      />
    </>
  );
}
