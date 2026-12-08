import { Copy, Plus, ShieldCheck } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { Button } from '@/components/ui/button';
import { FieldError, Input, Textarea } from '@/components/ui/input';
import { CommandLineInput } from '@/components/upstream-command-input';
import { KeyValueRowsField } from '@/components/upstream-kv-field';
import {
  FieldLabel,
  MANAGED_RUNTIME_OPTIONS,
  parseLines,
  RadioDotGroup,
  SERVICE_DATA_DIR_PLACEHOLDER,
  SHEET_GHOST_ACTION,
  SleepPolicySelect,
} from '@/components/upstream-sheet-fields';
import type { UpstreamSheetController } from '@/components/use-upstream-sheet-controller';
import type { DockerManagedMode, ManagedRuntimeKind } from '@/lib/api';
import { useI18n } from '@/lib/i18n';
import { isTauriDesktop, pickComposeFiles } from '@/lib/tauri';
import { copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

const RUNTIME_CMD_HINTS = {
  python: {
    presets: ['uvx', 'python'],
    cmd: 'uvx',
    line: 'uvx my-mcp-server --port 8080',
    args: 'my-mcp-server\n--port\n8080',
  },
  node: {
    presets: ['npx', 'node'],
    cmd: 'npx',
    line: 'npx -y @scope/mcp-http --port=8080',
    args: '-y\n@scope/mcp-http\n--port=8080',
  },
  binary: {
    presets: [] as string[],
    cmd: 'my-mcp-server',
    line: 'my-mcp-server --listen 127.0.0.1:8080',
    args: '--listen\n127.0.0.1:8080',
  },
} as const;

export function UpstreamManagedSection({ ctrl }: { ctrl: UpstreamSheetController }) {
  const { t } = useI18n();
  const { form, errors, isEdit, actions } = ctrl;
  const dockerModeOptions: ReadonlyArray<{ value: DockerManagedMode; label: string }> = [
    { value: 'managed', label: t('upstreamsForm.managed.dockerModeManaged') },
    { value: 'attach', label: t('upstreamsForm.managed.dockerModeAttach') },
    { value: 'compose', label: t('upstreamsForm.managed.dockerModeCompose') },
  ];
  const isDockerAttach = form.managedRuntime === 'docker' && form.managedDockerMode === 'attach';
  const isDockerCompose = form.managedRuntime === 'docker' && form.managedDockerMode === 'compose';
  const showDesktopFilePicker = isTauriDesktop();
  const panelRef = useRef<HTMLDivElement | null>(null);
  const pendingScrollRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handlePickComposeFiles = async () => {
    const existing = parseLines(form.managedDockerComposeFilesText);
    const picked = await pickComposeFiles(existing[existing.length - 1]);
    if (!mountedRef.current || picked.length === 0) return;
    const merged = [...existing];
    for (const file of picked) {
      if (!merged.includes(file)) merged.push(file);
    }
    ctrl.patchForm({ managedDockerComposeFilesText: merged.join('\n') });
    ctrl.patchErrors({ managedDockerComposeFiles: null });
    actions.clearPreflight();
  };

  useEffect(() => {
    if (!form.managedEnabled || !pendingScrollRef.current) return;
    pendingScrollRef.current = false;
    const rafId = window.requestAnimationFrame(() => {
      panelRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [form.managedEnabled]);

  const runtimeHint =
    form.managedRuntime === 'python'
      ? RUNTIME_CMD_HINTS.python
      : form.managedRuntime === 'node'
        ? RUNTIME_CMD_HINTS.node
        : RUNTIME_CMD_HINTS.binary;

  return (
    <div className="min-w-0 space-y-2.5 border-t border-border/80 pt-3">
      <div data-testid="remote-managed-toggle" className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <FieldLabel
            label={t('upstreamsForm.managed.toggleLabel')}
            tip={t('upstreamsForm.managed.toggleTip')}
          />
        </div>
        <DesktopSwitch
          checked={form.managedEnabled}
          onCheckedChange={(checked) => {
            pendingScrollRef.current = checked;
            ctrl.patchForm({ managedEnabled: checked });
            actions.clearPreflight();
          }}
          ariaLabel={t('upstreamsForm.managed.toggleAria')}
        />
      </div>

      {form.managedEnabled && (
        <div
          ref={panelRef}
          data-testid="remote-managed-panel"
          className="space-y-2.5 rounded-[9px] border border-border/85 bg-card-subtle/45 p-3"
        >
          {/* Row 1: runtime and idle sleep */}
          <div className="grid grid-cols-2 items-start gap-2.5">
            <div className="min-w-0 space-y-1.5">
              <FieldLabel label={t('upstreamsForm.managed.runtimeLabel')} />
              <Select
                value={form.managedRuntime}
                onValueChange={(next) => {
                  ctrl.patchForm({ managedRuntime: next as ManagedRuntimeKind });
                  ctrl.patchErrors({
                    managedCommand: null,
                    managedDockerImage: null,
                    managedDockerContainer: null,
                    managedDockerComposeFiles: null,
                  });
                  actions.clearPreflight();
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MANAGED_RUNTIME_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="min-w-0 space-y-1.5">
              <FieldLabel
                label={t('upstreamsForm.form.idleSleepLabel')}
                tip={t('upstreamsForm.managed.idleTip')}
              />
              <SleepPolicySelect
                policy={form.sleepPolicy}
                idleMinutes={form.idleSleepMinutes}
                error={ctrl.idleSleepError}
                resetKey={ctrl.resetKey}
                compactUnit
                onChange={ctrl.patchForm}
              />
            </div>
          </div>

          {/* Row 2: startup command or Docker config */}
          {form.managedRuntime !== 'docker' ? (
            <CommandLineInput
              label={t('upstreamsForm.form.commandLabel')}
              required
              tip={t('upstreamsForm.managed.commandTip')}
              command={form.managedCommand}
              args={form.managedArgs}
              error={errors.managedCommand}
              commandPlaceholder={runtimeHint.cmd}
              placeholder={runtimeHint.line}
              multilineArgsPlaceholder={runtimeHint.args}
              extraHeaderActions={
                runtimeHint.presets.length > 0 ? (
                  <div className="flex items-center gap-1">
                    {runtimeHint.presets.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          ctrl.patchForm({ managedCommand: preset });
                          ctrl.patchErrors({ managedCommand: null });
                        }}
                        className="rounded-[4px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.625rem] text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                ) : undefined
              }
              onChange={(nextCommand, nextArgs) => {
                ctrl.patchForm({ managedCommand: nextCommand, managedArgs: nextArgs });
                ctrl.patchErrors({ managedCommand: null });
              }}
            />
          ) : (
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <FieldLabel
                  label={t('upstreamsForm.managed.dockerAccessLabel')}
                  tip={t('upstreamsForm.managed.dockerAccessTip')}
                />
                <RadioDotGroup
                  ariaLabel={t('upstreamsForm.managed.dockerAccessAria')}
                  value={form.managedDockerMode}
                  options={dockerModeOptions}
                  compact
                  onChange={ctrl.handleSwitchDockerMode}
                />
              </div>

              {form.managedDockerMode === 'managed' ? (
                <>
                  <div className="grid grid-cols-2 items-start gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel label={t('upstreamsForm.managed.dockerImageLabel')} required />
                      <Input
                        value={form.managedDockerImage}
                        error={Boolean(errors.managedDockerImage)}
                        onChange={(e) => {
                          ctrl.patchForm({ managedDockerImage: e.target.value });
                          ctrl.patchErrors({ managedDockerImage: null });
                        }}
                        placeholder="org/mcp-server:latest"
                        className="bg-card font-mono"
                      />
                      <FieldError message={errors.managedDockerImage} />
                    </div>
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.managed.dockerContainerNameLabel')}
                        tip={t('upstreamsForm.managed.dockerContainerNameTip')}
                      />
                      <Input
                        value={form.managedDockerContainerName}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerContainerName: e.target.value })
                        }
                        placeholder={t('upstreamsForm.managed.dockerContainerNamePlaceholder')}
                        className="bg-card font-mono"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.managed.dockerPortsLabel')}
                        tip={t('upstreamsForm.managed.dockerPortsTip')}
                      />
                      <Textarea
                        rows={2}
                        value={form.managedDockerPortsText}
                        onChange={(e) => ctrl.patchForm({ managedDockerPortsText: e.target.value })}
                        placeholder="127.0.0.1:8080:8080"
                        className="min-h-[3.5rem] bg-card font-mono"
                      />
                    </div>
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.managed.dockerVolumesLabel')}
                        tip={t('upstreamsForm.managed.dockerVolumesTip')}
                      />
                      <Textarea
                        rows={2}
                        value={form.managedDockerVolumesText}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerVolumesText: e.target.value })
                        }
                        placeholder={`${SERVICE_DATA_DIR_PLACEHOLDER}:/data`}
                        className="min-h-[3.5rem] bg-card font-mono"
                      />
                    </div>
                  </div>
                </>
              ) : form.managedDockerMode === 'attach' ? (
                <div className="space-y-1.5">
                  <FieldLabel label={t('upstreamsForm.managed.attachContainerLabel')} required />
                  <Input
                    value={form.managedDockerContainerName}
                    error={Boolean(errors.managedDockerContainer)}
                    onChange={(e) => {
                      ctrl.patchForm({ managedDockerContainerName: e.target.value });
                      ctrl.patchErrors({ managedDockerContainer: null });
                    }}
                    placeholder="my-existing-mcp-container"
                    className="bg-card font-mono"
                  />
                  <FieldError message={errors.managedDockerContainer} />
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <FieldLabel
                        label={t('upstreamsForm.managed.composeFilesLabel')}
                        required
                        tip={t('upstreamsForm.managed.composeFilesTip')}
                      />
                      {showDesktopFilePicker && (
                        <button
                          type="button"
                          data-testid="pick-compose-files-btn"
                          onClick={() => void handlePickComposeFiles()}
                          className={cn(SHEET_GHOST_ACTION, 'h-5.5 gap-0.5')}
                        >
                          <Plus className="size-3" />
                          <span>{t('upstreamsForm.managed.pickFilesBtn')}</span>
                        </button>
                      )}
                    </div>
                    <Textarea
                      rows={2}
                      value={form.managedDockerComposeFilesText}
                      error={Boolean(errors.managedDockerComposeFiles)}
                      onChange={(e) => {
                        ctrl.patchForm({ managedDockerComposeFilesText: e.target.value });
                        ctrl.patchErrors({ managedDockerComposeFiles: null });
                      }}
                      placeholder="D:/Services/my-mcp/compose.yml"
                      className="min-h-[3.5rem] bg-card font-mono"
                    />
                    <FieldError message={errors.managedDockerComposeFiles} />
                  </div>
                  <div className="grid grid-cols-2 items-start gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.managed.composeProjectLabel')}
                        tip={t('upstreamsForm.managed.composeProjectTip')}
                      />
                      <Input
                        value={form.managedDockerComposeProject}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerComposeProject: e.target.value })
                        }
                        placeholder={t('upstreamsForm.managed.composeProjectPlaceholder')}
                        className="bg-card font-mono"
                      />
                    </div>
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.managed.composeEnvFileLabel')}
                        tip={t('upstreamsForm.managed.composeEnvFileTip')}
                      />
                      <Input
                        value={form.managedDockerComposeEnvFile}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerComposeEnvFile: e.target.value })
                        }
                        placeholder={t('upstreamsForm.managed.composeEnvFilePlaceholder')}
                        className="bg-card font-mono"
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {/* Managed environment variables */}
          {isDockerAttach ? (
            <p className="text-[0.6875rem] text-ink-3">
              {t('upstreamsForm.managed.attachEnvNote')}
            </p>
          ) : isDockerCompose ? (
            <p className="text-[0.6875rem] text-ink-3">
              {t('upstreamsForm.managed.composeEnvNote')}
            </p>
          ) : (
            <KeyValueRowsField
              label={t('upstreamsForm.managed.envLabel')}
              tip={t('upstreamsForm.managed.envTip')}
              addButtonLabel={t('upstreamsForm.form.addEnvBtn')}
              keyPlaceholder="DATA_DIR"
              valuePlaceholder="${serviceDataDir}"
              rows={form.managedEnvRows}
              parsedCount={ctrl.kvMaps.managedEnv.count}
              parsedError={ctrl.kvMaps.managedEnv.error}
              isEdit={isEdit}
              showSecrets={ctrl.showSecrets}
              redactedMap={ctrl.redactedPreview.definition?.managed?.env}
              onToggleSecrets={ctrl.toggleSecrets}
              onChange={(nextRows) => ctrl.patchForm({ managedEnvRows: nextRows })}
            />
          )}

          {/* Preflight check and command preview */}
          <div className="space-y-2 border-t border-border/75 pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.71875rem] font-medium text-ink-2">
                {t('upstreamsForm.managed.preflightHeader')}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={actions.preflightLoading}
                onClick={() => void actions.handlePreflightManaged()}
                className="h-6.5 rounded-[6px] px-2 text-[0.6875rem]"
              >
                <ShieldCheck className="size-3.5" />
                {actions.preflightLoading
                  ? t('upstreamsForm.managed.preflightChecking')
                  : t('upstreamsForm.managed.preflightBtn')}
              </Button>
            </div>

            {actions.preflightError && <FieldError message={actions.preflightError} />}

            {actions.preflightResult && (
              <div
                className={cn(
                  'space-y-2 rounded-[8px] border p-2.5 text-[0.71875rem]',
                  actions.preflightResult.available
                    ? 'border-emerald-500/25 bg-emerald-500/[0.06]'
                    : 'border-destructive/30 bg-destructive/[0.06]',
                )}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span
                    className={cn(
                      'inline-flex items-center gap-1.5 font-medium',
                      actions.preflightResult.available
                        ? 'text-emerald-700 dark:text-emerald-300'
                        : 'text-destructive',
                    )}
                  >
                    <span
                      className={cn(
                        'size-1.5 rounded-full',
                        actions.preflightResult.available ? 'bg-emerald-500' : 'bg-destructive',
                      )}
                    />
                    {actions.preflightResult.available
                      ? t('upstreamsForm.managed.preflightOk')
                      : actions.preflightResult.error ||
                        t('upstreamsForm.managed.preflightFailedDefault')}
                  </span>
                  {actions.preflightResult.targetPort != null && (
                    <span className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.65625rem] tabular-nums text-ink-2">
                      {actions.preflightResult.portAvailable === false
                        ? t('upstreamsForm.managed.portBusy', {
                            port: actions.preflightResult.targetPort,
                          })
                        : t('upstreamsForm.managed.portFree', {
                            port: actions.preflightResult.targetPort,
                          })}
                    </span>
                  )}
                </div>
                {actions.preflightResult.commandPreview && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[0.65625rem] text-ink-3">
                        {t('upstreamsForm.managed.launchCommandLabel')}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void copyWithToast(
                            actions.preflightResult?.commandPreview || '',
                            t('upstreamsForm.managed.copiedCommandToast'),
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[0.65625rem] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                      >
                        <Copy className="size-3" />
                        {t('common.copy')}
                      </button>
                    </div>
                    <pre className="max-h-24 overflow-auto rounded-[6px] border border-border bg-card px-2 py-1.5 font-mono text-[0.6875rem] leading-relaxed text-foreground whitespace-pre-wrap break-all">
                      {actions.preflightResult.commandPreview}
                    </pre>
                  </div>
                )}
                {actions.preflightResult.stopCommandPreview && (
                  <div className="truncate font-mono text-[0.65625rem] text-ink-3">
                    {t('upstreamsForm.managed.sleepBehavior', {
                      command: actions.preflightResult.stopCommandPreview,
                    })}
                  </div>
                )}
                {actions.preflightResult.serviceDataDir && (
                  <div className="truncate font-mono text-[0.65625rem] text-ink-3">
                    {t('upstreamsForm.managed.dataDir', {
                      dir: actions.preflightResult.serviceDataDir,
                    })}
                  </div>
                )}
                {actions.preflightResult.warnings.length > 0 && (
                  <ul className="space-y-0.5 text-[0.6875rem] text-amber-700 dark:text-amber-300">
                    {actions.preflightResult.warnings.map((w) => (
                      <li key={w}>· {w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
