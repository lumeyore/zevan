import { CaretDown, CheckCircle, Lightning, Sparkle, WarningCircle } from '@phosphor-icons/react';
import { useEffect, useMemo, useState } from 'react';
import { InfoTooltip } from '@/components/info-tooltip';
import {
  ProjectScopeEditor,
  type ProjectScopeOption,
  validateProjectScope,
} from '@/components/project-scope-popover';
import { Button } from '@/components/ui/button';
import { FieldError, Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';
import { IconPickerDialog, UpstreamIconButton } from '@/components/upstream-icon';
import {
  KeyValueRowsField,
  type KvRow,
  kvMapToRows,
  kvRowsToMap,
} from '@/components/upstream-kv-field';
import { TransportSegmented } from '@/components/upstream-sheet-fields';
import {
  createUpstream,
  type ProjectScope,
  type ProjectScopeMode,
  type TestConnectionResult,
  type TransportKind,
  testUpstreamConnection,
  type UpstreamDef,
} from '@/lib/api';
import { formatConnectionError, formatTokensK, getErrorMessage } from '@/lib/format';
import { useI18n } from '@/lib/i18n';
import { appToast } from '@/lib/toast';
import { splitCommandLine } from '@/lib/upstream-command';
import { validateUpstreamSlug } from '@/lib/upstream-json';
import { cn } from '@/lib/utils';
import { fmtMcpText, useMcpV3Text } from '@/locales/v3/mcp-redesign';
import type { MarketDraft } from '../market/catalog';
import { type McpProjectMeta, parseSmartPasteMcpConfig } from './mcp-v3-helpers';

const SAMPLE_JSON = JSON.stringify(
  {
    mcpServers: {
      playwright: {
        command: 'npx',
        args: ['-y', '@playwright/mcp'],
      },
    },
  },
  null,
  2,
);

const SAMPLE_NPX = 'npx -y @modelcontextprotocol/server-filesystem D:/MySpace';

export interface McpAddModalProps {
  initialDraft?: MarketDraft;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: readonly McpProjectMeta[];
  defaultProjectId?: string;
  onCreated: (name: string) => Promise<void> | void;
}

function estimateToolsTokens(tools: TestConnectionResult['tools']): number {
  return tools.reduce((sum, item) => {
    const chars = item.name.length + (item.description?.length ?? 0);
    return sum + Math.max(40, Math.ceil(chars / 4) + 32);
  }, 0);
}

/** Smart-paste-first "+ Add MCP" modal with manual fallback, connection test, and 1-step scope selector */
export function McpAddModal({
  initialDraft,
  open,
  onOpenChange,
  projects,
  defaultProjectId,
  onCreated,
}: McpAddModalProps) {
  const { locale, t } = useI18n();
  const text = useMcpV3Text(locale);

  const [pasteText, setPasteText] = useState('');
  const [parseSummary, setParseSummary] = useState<string | null>(null);
  const [parseNotice, setParseNotice] = useState<string | null>(null);

  const [icon, setIcon] = useState<string>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<TransportKind>('stdio');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [url, setUrl] = useState('');
  const [envRows, setEnvRows] = useState<KvRow[]>([]);
  const [headersRows, setHeadersRows] = useState<KvRow[]>([]);
  const [showSecrets, setShowSecrets] = useState(false);
  const [dockerImage, setDockerImage] = useState('');
  const [useDocker, setUseDocker] = useState(false);

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [scopeMode, setScopeMode] = useState<ProjectScopeMode>(
    defaultProjectId ? 'selected' : 'all',
  );
  const [selectedProjects, setSelectedProjects] = useState<string[]>(
    defaultProjectId ? [defaultProjectId] : [],
  );

  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<TestConnectionResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const seed = initialDraft ? parseSmartPasteMcpConfig(initialDraft.config) : null;
    setPasteText(initialDraft?.config ?? '');
    setParseSummary(null);
    setParseNotice(null);
    setIcon(undefined);
    setPickerOpen(false);
    setName(seed?.name ?? '');
    setTransport(seed?.transport ?? 'stdio');
    setCommand(seed?.command ?? '');
    setArgsText(seed?.args.join('\n') ?? '');
    setCwd('');
    setUrl(seed?.url ?? '');
    const required = kvMapToRows(
      Object.fromEntries((initialDraft?.required ?? []).map((key) => [key, ''])),
    );
    setEnvRows(seed?.transport === 'stdio' ? required : []);
    setHeadersRows(seed?.transport === 'stdio' ? [] : required);
    setShowSecrets(false);
    setDockerImage('');
    setUseDocker(false);
    setAdvancedOpen(required.length > 0);
    setScopeMode(defaultProjectId ? 'selected' : 'all');
    setSelectedProjects(defaultProjectId ? [defaultProjectId] : []);
    setTestResult(null);
    setFormError(null);
    setTesting(false);
    setSaving(false);
  }, [open, defaultProjectId, initialDraft]);

  const applyPaste = (raw: string) => {
    setPasteText(raw);
    setTestResult(null);
    setFormError(null);
    if (!raw.trim()) {
      setParseSummary(null);
      setParseNotice(null);
      return;
    }
    const parsed = parseSmartPasteMcpConfig(raw);
    if (!parsed) {
      setParseSummary(null);
      setParseNotice(text.addModal.parseUnrecognized);
      return;
    }
    setParseSummary(parsed.summary);
    setParseNotice(null);
    setName(parsed.name);
    setTransport(parsed.transport);
    setCommand(parsed.command);
    setArgsText(parsed.args.join('\n'));
    setCwd(parsed.cwd ?? '');
    setUrl(parsed.url);
    setEnvRows(kvMapToRows(parsed.env));
    setHeadersRows(kvMapToRows(parsed.headers));
    if (Object.keys(parsed.env).length > 0 || Object.keys(parsed.headers).length > 0) {
      setAdvancedOpen(true);
    }
  };

  const envParsed = useMemo(() => kvRowsToMap(envRows), [envRows]);
  const headersParsed = useMemo(() => kvRowsToMap(headersRows), [headersRows]);

  const projectOptions = useMemo<ProjectScopeOption[]>(
    () => projects.map((p) => ({ id: p.id, name: p.name, color: p.color })),
    [projects],
  );

  const projectScope: ProjectScope = useMemo(
    () =>
      scopeMode === 'selected'
        ? { mode: 'selected', projects: selectedProjects }
        : { mode: scopeMode, projects: [] },
    [scopeMode, selectedProjects],
  );

  const scopeError = useMemo(
    () => validateProjectScope(projectScope, locale),
    [projectScope, locale],
  );

  const buildCandidateDefinition = (): { cleanName: string; definition: UpstreamDef } | null => {
    const cleanName = name.trim();
    const slugErr = validateUpstreamSlug(cleanName, locale);
    if (!cleanName || slugErr) {
      setFormError(slugErr || text.addModal.nameRequired);
      return null;
    }
    if (scopeError) {
      setFormError(scopeError);
      return null;
    }

    const envRes = kvRowsToMap(envRows);
    const headersRes = kvRowsToMap(headersRows);
    if (envRes.error || headersRes.error) {
      setFormError(envRes.error || headersRes.error);
      return null;
    }

    if (initialDraft?.required.length) {
      const fields = transport === 'stdio' ? envRes.map : headersRes.map;
      const seed = parseSmartPasteMcpConfig(initialDraft.config);
      const missing = initialDraft.required.filter(
        (key) =>
          seed?.transport !== transport ||
          !Object.entries(fields).some(
            ([field, value]) =>
              (transport === 'stdio' ? field === key : field.toLowerCase() === key.toLowerCase()) &&
              value.trim().length > 0,
          ),
      );
      if (missing.length) {
        setAdvancedOpen(true);
        setFormError(t('market.required', { fields: missing.join(', ') }));
        return null;
      }
    }

    if (transport === 'stdio') {
      const cleanCmd = command.trim();
      if (!cleanCmd) {
        setFormError(text.addModal.endpointRequired);
        return null;
      }
      const explicitArgs = argsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const split = explicitArgs.length === 0 ? splitCommandLine(cleanCmd) : null;
      const finalCommand = split ? split.command : cleanCmd;
      const finalArgs = split ? split.args : explicitArgs;
      const def: UpstreamDef = {
        transport: 'stdio',
        enabled: true,
        command: finalCommand,
        args: finalArgs,
        ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
        ...(Object.keys(envRes.map).length > 0 ? { env: envRes.map } : {}),
        sleepPolicy: 'on_demand',
        idleSleepSec: 600,
        projectScope,
      };
      return { cleanName, definition: def };
    }

    const cleanUrl = url.trim();
    if (!cleanUrl) {
      setFormError(text.addModal.endpointRequired);
      return null;
    }
    const def: UpstreamDef = {
      transport,
      enabled: true,
      url: cleanUrl,
      ...(Object.keys(headersRes.map).length > 0 ? { headers: headersRes.map } : {}),
      ...(useDocker && dockerImage.trim()
        ? {
            managed: {
              enabled: true,
              runtime: 'docker',
              docker: { mode: 'managed', image: dockerImage.trim() },
            },
          }
        : {}),
      projectScope,
    };
    return { cleanName, definition: def };
  };

  const handleTest = async () => {
    if (testing || saving) return;
    setFormError(null);
    const built = buildCandidateDefinition();
    if (!built) return;
    setTesting(true);
    setTestResult(null);
    try {
      const res = await testUpstreamConnection({
        scope: 'global',
        name: built.cleanName,
        definition: built.definition,
      });
      setTestResult(res);
    } catch (err: unknown) {
      setTestResult({
        ok: false,
        durationMs: 0,
        serverInfo: null,
        instructions: null,
        tools: [],
        stderrTail: [],
        error: getErrorMessage(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    setFormError(null);
    const built = buildCandidateDefinition();
    if (!built) return;
    setSaving(true);
    try {
      await createUpstream({
        scope: 'global',
        name: built.cleanName,
        definition: { ...built.definition, ...(icon && { icon }), enabled: !initialDraft },
      });
      appToast.success(
        initialDraft
          ? t('market.saved', { name: built.cleanName })
          : fmtMcpText(text.addModal.createSuccess, { name: built.cleanName }),
      );
      onOpenChange(false);
      await onCreated(built.cleanName);
    } catch (err: unknown) {
      const msg = getErrorMessage(err);
      setFormError(msg);
      appToast.error(text.addModal.createFailed, msg);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-mcp-add-modal="true"
        className="max-h-[88vh] w-[min(94vw,35rem)] overflow-hidden p-0"
      >
        <DialogHeader className="border-b border-border px-5 py-3.5">
          <DialogTitle className="text-[0.9375rem] font-semibold text-foreground">
            {text.addModal.title}
          </DialogTitle>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {/* Smart-paste-first recognition section */}
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="inline-flex items-center gap-1.5">
                <label
                  htmlFor="mcp-smart-paste-input"
                  className="inline-flex items-center gap-1.5 text-[0.75rem] font-medium text-ink-2"
                >
                  <Sparkle className="size-3.5 text-foreground" aria-hidden="true" />
                  <span>{text.addModal.smartPasteLabel}</span>
                </label>
                <InfoTooltip
                  content={text.addModal.smartPasteTip}
                  ariaLabel={text.addModal.smartPasteLabel}
                />
              </div>
              <div className="flex items-center gap-1">
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-mcp-sample-json="true"
                  onClick={() => applyPaste(SAMPLE_JSON)}
                  className="h-6 rounded-[6px] px-2 text-[11px]"
                >
                  {text.addModal.sampleJson}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  data-mcp-sample-npx="true"
                  onClick={() => applyPaste(SAMPLE_NPX)}
                  className="h-6 rounded-[6px] px-2 text-[11px]"
                >
                  {text.addModal.sampleNpx}
                </Button>
              </div>
            </div>

            <textarea
              id="mcp-smart-paste-input"
              data-mcp-smart-paste="true"
              value={pasteText}
              onChange={(e) => applyPaste(e.target.value)}
              placeholder={text.addModal.smartPastePlaceholder}
              rows={3}
              className="zv-input-base resize-y px-3 py-2 font-mono text-[11.5px]"
            />

            {parseSummary ? (
              <div
                data-mcp-parsed-banner="true"
                className="flex items-center gap-1.5 rounded-[7px] border border-emerald-500/25 bg-emerald-500/[0.08] px-2.5 py-1.5 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-300"
              >
                <CheckCircle weight="fill" className="size-3.5 shrink-0" />
                <span>
                  {text.addModal.parsedHeading}: {parseSummary}
                </span>
              </div>
            ) : parseNotice ? (
              <p className="text-[11.5px] text-ink-3">{parseNotice}</p>
            ) : null}
          </div>

          {/* Core manual fields (always synchronized with smart-paste) */}
          <div className="space-y-3 rounded-[9px] border border-border bg-card p-3.5">
            <TransportSegmented value={transport} onChange={setTransport} />
            {!!initialDraft?.required.length && (
              <p className="break-words text-[0.75rem] text-ink-2">
                {t('market.required', { fields: initialDraft.required.join(', ') })}
              </p>
            )}

            <div className="space-y-1">
              <label
                htmlFor="mcp-add-name"
                className="block text-[0.71875rem] font-medium text-ink-2"
              >
                {text.addModal.serviceNameLabel}
              </label>
              <div className="flex items-center gap-2">
                <UpstreamIconButton
                  icon={icon}
                  size="sm"
                  ariaHaspopup="dialog"
                  ariaExpanded={pickerOpen}
                  disabled={saving}
                  onClick={() => setPickerOpen(true)}
                />
                <Input
                  id="mcp-add-name"
                  data-mcp-add-name="true"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setFormError(null);
                  }}
                  placeholder={text.addModal.serviceNamePlaceholder}
                  className="min-w-0 flex-1 font-mono text-[0.78125rem]"
                />
              </div>
              <IconPickerDialog
                open={pickerOpen}
                onOpenChange={setPickerOpen}
                value={icon}
                serviceName={name}
                onSave={(next) => {
                  setIcon(next);
                  setPickerOpen(false);
                }}
              />
            </div>

            {transport === 'stdio' ? (
              <div className="space-y-1">
                <label
                  htmlFor="mcp-add-command"
                  className="block text-[0.71875rem] font-medium text-ink-2"
                >
                  {text.addModal.commandLabel}
                </label>
                <Input
                  id="mcp-add-command"
                  data-mcp-add-command="true"
                  value={command}
                  onChange={(e) => {
                    setCommand(e.target.value);
                    setFormError(null);
                  }}
                  placeholder={text.addModal.commandPlaceholder}
                  className="font-mono text-[0.78125rem]"
                />
              </div>
            ) : (
              <div className="space-y-1">
                <label
                  htmlFor="mcp-add-url"
                  className="block text-[0.71875rem] font-medium text-ink-2"
                >
                  {text.addModal.urlLabel}
                </label>
                <Input
                  id="mcp-add-url"
                  data-mcp-add-url="true"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setFormError(null);
                  }}
                  placeholder={text.addModal.urlPlaceholder}
                  className="font-mono text-[0.78125rem]"
                />
              </div>
            )}

            {/* Collapsible advanced options */}
            <div className="border-t border-border/70 pt-2">
              <button
                type="button"
                aria-expanded={advancedOpen}
                data-mcp-add-advanced-toggle="true"
                onClick={() => setAdvancedOpen((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1.5 text-[0.71875rem] font-medium text-ink-2 hover:text-foreground"
              >
                <CaretDown
                  className={cn('size-3 transition-transform', advancedOpen && 'rotate-180')}
                />
                <span>{text.addModal.advancedOptionsToggle}</span>
              </button>

              {advancedOpen ? (
                <div className="mt-3 space-y-3">
                  {transport === 'stdio' ? (
                    <>
                      <div className="space-y-1">
                        <label
                          htmlFor="mcp-add-args"
                          className="block text-[0.71875rem] font-medium text-ink-2"
                        >
                          {text.addModal.argsLabel}
                        </label>
                        <textarea
                          id="mcp-add-args"
                          value={argsText}
                          onChange={(e) => setArgsText(e.target.value)}
                          placeholder={text.addModal.argsPlaceholder}
                          rows={2}
                          className="zv-input-base py-1.5 font-mono text-[11.5px]"
                        />
                      </div>
                      <KeyValueRowsField
                        label={text.detail.configEnvLabel}
                        tip={t('upstreamsForm.form.envTip')}
                        addButtonLabel={t('upstreamsForm.form.addEnvBtn')}
                        rows={envRows}
                        parsedCount={envParsed.count}
                        parsedError={envParsed.error}
                        isEdit={false}
                        showSecrets={showSecrets}
                        onToggleSecrets={() => setShowSecrets((prev) => !prev)}
                        onChange={setEnvRows}
                        keyPlaceholder="KEY"
                        valuePlaceholder="VALUE"
                      />
                    </>
                  ) : (
                    <>
                      <KeyValueRowsField
                        label={text.detail.configHeadersLabel}
                        tip={t('upstreamsForm.form.headersTip')}
                        addButtonLabel={t('upstreamsForm.form.addHeaderBtn')}
                        rows={headersRows}
                        parsedCount={headersParsed.count}
                        parsedError={headersParsed.error}
                        isEdit={false}
                        showSecrets={showSecrets}
                        onToggleSecrets={() => setShowSecrets((prev) => !prev)}
                        onChange={setHeadersRows}
                        keyPlaceholder="Authorization"
                        valuePlaceholder="Bearer ..."
                      />
                      <label className="flex cursor-pointer items-center gap-2 text-[0.75rem] text-ink-2">
                        <input
                          type="checkbox"
                          checked={useDocker}
                          onChange={(e) => setUseDocker(e.target.checked)}
                          className="rounded-[4px]"
                        />
                        <span>{text.addModal.useDockerManaged}</span>
                      </label>
                      {useDocker ? (
                        <Input
                          value={dockerImage}
                          onChange={(e) => setDockerImage(e.target.value)}
                          placeholder="ghcr.io/org/mcp-server:latest"
                          className="font-mono text-[0.75rem]"
                        />
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </div>
          </div>

          {/* 1-step scope selector */}
          <div className="space-y-1.5">
            <div className="text-[0.71875rem] font-medium text-ink-2">
              {text.addModal.scopeLabel}
            </div>
            <ProjectScopeEditor
              mode={scopeMode}
              selectedProjects={selectedProjects}
              projects={projectOptions}
              compact
              error={scopeError}
              onModeChange={setScopeMode}
              onToggleProject={(pid) =>
                setSelectedProjects((prev) =>
                  prev.includes(pid) ? prev.filter((x) => x !== pid) : [...prev, pid],
                )
              }
            />
          </div>

          {testResult ? (
            <div
              data-mcp-test-result={testResult.ok ? 'ok' : 'error'}
              className={cn(
                'flex items-start gap-2 rounded-[8px] border px-3 py-2 text-[0.75rem]',
                testResult.ok
                  ? 'border-emerald-500/30 bg-emerald-500/[0.08] text-emerald-700 dark:text-emerald-300'
                  : 'border-orange-500/35 bg-orange-500/[0.08] text-[#c2410c] dark:text-orange-300',
              )}
            >
              {testResult.ok ? (
                <CheckCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
              ) : (
                <WarningCircle weight="fill" className="mt-0.5 size-4 shrink-0" />
              )}
              <span>
                {testResult.ok
                  ? fmtMcpText(text.addModal.testSuccess, {
                      count: testResult.tools.length,
                      tokens: formatTokensK(estimateToolsTokens(testResult.tools)),
                    })
                  : fmtMcpText(text.addModal.testFailed, {
                      error: formatConnectionError(testResult.error).summary,
                    })}
              </span>
            </div>
          ) : null}

          <FieldError message={formError} />
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card-subtle/60 px-5 py-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={testing || saving}
            data-mcp-add-test="true"
            onClick={() => void handleTest()}
          >
            <Lightning className={cn('size-3.5', testing && 'animate-pulse')} />
            <span>{testing ? text.actions.testing : text.actions.testConnection}</span>
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={() => onOpenChange(false)}
            >
              {text.actions.cancel}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={saving}
              data-mcp-add-submit="true"
              onClick={() => void handleSave()}
            >
              {saving
                ? text.actions.saving
                : initialDraft
                  ? t('market.saveDisabled')
                  : text.actions.saveAndEnable}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
