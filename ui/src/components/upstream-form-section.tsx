import { CaretDown, Copy, Plus, X } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import { DesktopSwitch } from '@/components/desktop-switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/motion/select';
import { ProjectScopeEditor, type ProjectScopeOption } from '@/components/project-scope-popover';
import { FieldError, Input, Textarea } from '@/components/ui/input';
import { CommandLineInput } from '@/components/upstream-command-input';
import { KeyValueRowsField } from '@/components/upstream-kv-field';
import { UpstreamManagedSection } from '@/components/upstream-managed-section';
import {
  FieldLabel,
  SERVICE_DATA_DIR_PLACEHOLDER,
  SHEET_GHOST_ACTION,
  SleepPolicySelect,
} from '@/components/upstream-sheet-fields';
import { buildAdvancedSummary } from '@/components/upstream-sheet-model';
import { UpstreamVisibilityEditor } from '@/components/upstream-visibility-editor';
import type { UpstreamSheetController } from '@/components/use-upstream-sheet-controller';
import { useI18n } from '@/lib/i18n';
import { copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export function UpstreamFormSection({
  ctrl,
  isDark,
  projects,
}: {
  ctrl: UpstreamSheetController;
  isDark: boolean;
  projects: ReadonlyArray<ProjectScopeOption>;
}) {
  const { t, plural } = useI18n();
  const { form, errors, isEdit } = ctrl;
  const aliasInputRef = useRef<HTMLInputElement | null>(null);
  const advancedSummary = buildAdvancedSummary(form);

  useEffect(() => {
    if (ctrl.aliasAutoFocusSeq > 0 && ctrl.aliasExpanded) {
      aliasInputRef.current?.focus();
    }
  }, [ctrl.aliasAutoFocusSeq, ctrl.aliasExpanded]);

  const aliasTriggerBtn = (
    <button
      type="button"
      data-testid="expand-alias-btn"
      onClick={ctrl.expandAlias}
      className={cn(SHEET_GHOST_ACTION, 'h-5.5 gap-0.5')}
    >
      <Plus className="size-3" />
      <span>{t('upstreamsForm.form.displayAlias')}</span>
    </button>
  );

  const aliasFieldBlock = ctrl.aliasExpanded ? (
    <div data-testid="alias-field-row" className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <FieldLabel
          label={t('upstreamsForm.form.displayAlias')}
          tip={t('upstreamsForm.form.displayAliasTip')}
        />
        {!form.title.trim() && (
          <button
            type="button"
            aria-label={t('upstreamsForm.form.collapseAliasAria')}
            onClick={ctrl.collapseAlias}
            className="inline-flex size-5 items-center justify-center rounded-[5px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
          >
            <X className="size-3" />
          </button>
        )}
      </div>
      <Input
        ref={aliasInputRef}
        value={form.title}
        onChange={(e) => ctrl.patchForm({ title: e.target.value })}
        placeholder={t('upstreamsForm.form.displayAliasPlaceholder')}
      />
    </div>
  ) : null;

  return (
    <>
      {!isEdit && aliasFieldBlock}

      {form.transport === 'stdio' ? (
        <>
          <div className={cn('min-w-0 space-y-3', !isEdit && 'border-t border-border/80 pt-3')}>
            <CommandLineInput
              label={t('upstreamsForm.form.commandLabel')}
              required
              tip={t('upstreamsForm.form.commandTip')}
              command={form.command}
              args={form.args}
              error={errors.command}
              placeholder="npx -y @scope/mcp-server"
              extraHeaderActions={isEdit && !ctrl.aliasExpanded ? aliasTriggerBtn : undefined}
              onPasteJson={ctrl.handleFormJsonPaste}
              onChange={(nextCommand, nextArgs) => {
                ctrl.patchForm({ command: nextCommand, args: nextArgs });
                ctrl.patchErrors({ command: null });
              }}
            />

            {isEdit && aliasFieldBlock}

            <KeyValueRowsField
              label={t('upstreamsForm.form.envLabel')}
              tip={t('upstreamsForm.form.envTip')}
              addButtonLabel={t('upstreamsForm.form.addEnvBtn')}
              keyPlaceholder="API_KEY"
              valuePlaceholder="${env:MY_API_KEY}"
              rows={form.envRows}
              parsedCount={ctrl.kvMaps.env.count}
              parsedError={ctrl.kvMaps.env.error}
              isEdit={isEdit}
              showSecrets={ctrl.showSecrets}
              redactedMap={ctrl.redactedPreview.definition?.env}
              onToggleSecrets={ctrl.toggleSecrets}
              onChange={(nextRows) => ctrl.patchForm({ envRows: nextRows })}
            />
          </div>

          <div
            data-testid="stdio-managed-anchor"
            className="min-w-0 space-y-1.5 border-t border-border/80 pt-3"
          >
            <div className="flex items-center justify-between gap-2">
              <FieldLabel
                label={t('upstreamsForm.form.idleSleepLabel')}
                tip={t('upstreamsForm.form.stdioIdleTip')}
              />
              <span className="inline-flex shrink-0 items-center rounded-[5px] bg-status-soft px-1.5 py-[2px] text-[0.65625rem] leading-none font-medium text-status-ink">
                {t('upstreamsForm.form.managedByZevanBadge')}
              </span>
            </div>
            <SleepPolicySelect
              policy={form.sleepPolicy}
              idleMinutes={form.idleSleepMinutes}
              error={ctrl.idleSleepError}
              resetKey={ctrl.resetKey}
              onChange={ctrl.patchForm}
            />
          </div>
        </>
      ) : (
        <>
          <div className={cn('min-w-0 space-y-3', !isEdit && 'border-t border-border/80 pt-3')}>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <FieldLabel
                  label={t('upstreamsForm.form.urlLabel')}
                  required
                  tip={t('upstreamsForm.form.urlTip')}
                />
                {isEdit && !ctrl.aliasExpanded && aliasTriggerBtn}
              </div>
              <Input
                value={form.url}
                error={Boolean(ctrl.effectiveUrlError)}
                onPaste={ctrl.handleFormJsonPaste}
                onChange={(e) => {
                  ctrl.patchForm({ url: e.target.value });
                  ctrl.patchErrors({ url: null });
                }}
                placeholder="https://example.com/mcp"
                className="font-mono"
              />
              <FieldError message={ctrl.effectiveUrlError} />
            </div>

            {isEdit && aliasFieldBlock}

            <KeyValueRowsField
              label={t('upstreamsForm.form.headersLabel')}
              tip={t('upstreamsForm.form.headersTip')}
              addButtonLabel={t('upstreamsForm.form.addHeaderBtn')}
              keyPlaceholder="Authorization"
              valuePlaceholder="Bearer ${env:API_TOKEN}"
              rows={form.headersRows}
              parsedCount={ctrl.kvMaps.headers.count}
              parsedError={ctrl.kvMaps.headers.error}
              isEdit={isEdit}
              showSecrets={ctrl.showSecrets}
              redactedMap={ctrl.redactedPreview.definition?.headers}
              onToggleSecrets={ctrl.toggleSecrets}
              onChange={(nextRows) => ctrl.patchForm({ headersRows: nextRows })}
            />
          </div>

          <UpstreamManagedSection ctrl={ctrl} />
        </>
      )}

      {/* Project scope */}
      <div
        data-testid="form-project-scope-section"
        className="min-w-0 space-y-2 border-t border-border/80 pt-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel
            label={t('upstreams.projectScope.label')}
            tip={t('upstreams.projectScope.tooltip')}
          />
          {form.projectScopeMode === 'selected' && (
            <span
              data-testid="form-project-scope-count"
              className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2"
            >
              {plural(form.selectedProjects.length, {
                one: t('upstreams.projectScope.selectedCountOne'),
                other: t('upstreams.projectScope.selectedCountOther'),
              })}
            </span>
          )}
        </div>

        <ProjectScopeEditor
          mode={form.projectScopeMode}
          selectedProjects={form.selectedProjects}
          projects={projects}
          error={ctrl.projectScopeError || errors.projectScope}
          onModeChange={ctrl.handleProjectScopeModeChange}
          onToggleProject={ctrl.handleToggleProjectScopeId}
        />
      </div>

      {/* Client visibility */}
      <div className="min-w-0 space-y-2 border-t border-border/80 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel
            label={t('upstreamsForm.form.visibilityLabel')}
            tip={t('upstreamsForm.form.visibilityTip')}
          />
          {form.agentMode === 'only' && form.selectedAgents.length > 0 && (
            <span className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2">
              {plural(form.selectedAgents.length, {
                one: t('upstreams.visibility.selectedCountOne', {
                  count: form.selectedAgents.length,
                }),
                other: t('upstreams.visibility.selectedCountOther', {
                  count: form.selectedAgents.length,
                }),
              })}
            </span>
          )}
        </div>

        <UpstreamVisibilityEditor
          mode={form.agentMode}
          selectedAgents={form.selectedAgents}
          registeredTokens={ctrl.registeredTokens}
          isDark={isDark}
          error={errors.agent}
          onModeChange={ctrl.handleSwitchAgentMode}
          onToggleAgent={ctrl.handleToggleAgent}
        />
      </div>

      {/* Unified advanced settings */}
      <div data-testid="unified-advanced-section" className="border-t border-border/80 pt-3">
        <button
          type="button"
          aria-expanded={ctrl.formAdvancedOpen}
          onClick={ctrl.toggleFormAdvanced}
          className="flex w-full items-center justify-between gap-2 rounded-[6px] py-0.5 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer"
        >
          <span className="shrink-0">{t('upstreamsForm.form.advancedTitle')}</span>
          <span className="flex min-w-0 items-center gap-1.5">
            {!ctrl.formAdvancedOpen && advancedSummary && (
              <span
                data-testid="advanced-summary"
                className="truncate text-[0.6875rem] font-normal text-ink-3"
              >
                {advancedSummary}
              </span>
            )}
            <CaretDown
              weight="bold"
              className={cn(
                'size-3.5 shrink-0 transition-transform',
                ctrl.formAdvancedOpen && 'rotate-180',
              )}
            />
          </span>
        </button>

        {ctrl.formAdvancedOpen && (
          <div className="mt-3 space-y-3">
            <div className="grid grid-cols-2 gap-2.5">
              {form.transport === 'stdio' && (
                <div className="min-w-0 space-y-1.5">
                  <FieldLabel
                    label={t('upstreamsForm.form.shareScopeLabel')}
                    tip={t('upstreamsForm.form.shareScopeTip')}
                  />
                  <Select value={form.share} onValueChange={(v) => ctrl.patchForm({ share: v })}>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="__default__">{t('format.shareScope.auto')}</SelectItem>
                      <SelectItem value="session">{t('format.shareScope.session')}</SelectItem>
                      <SelectItem value="project">{t('format.shareScope.project')}</SelectItem>
                      <SelectItem value="global">{t('format.shareScope.global')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              )}
              <div
                className={cn('min-w-0 space-y-1.5', form.transport !== 'stdio' && 'col-span-2')}
              >
                <FieldLabel
                  label={t('upstreamsForm.form.timeoutSecLabel')}
                  tip={t('upstreamsForm.form.timeoutSecTip')}
                />
                <Input
                  type="number"
                  value={form.startupTimeoutSec}
                  onChange={(e) => ctrl.patchForm({ startupTimeoutSec: e.target.value })}
                  placeholder="3000"
                  className="tabular-nums"
                />
              </div>
              {form.transport === 'stdio' && (
                <div className="col-span-2 min-w-0 space-y-1.5">
                  <FieldLabel
                    label={t('upstreamsForm.form.cwdLabel')}
                    tip={t('upstreamsForm.form.cwdStdioTip')}
                  />
                  <Input
                    value={form.cwd}
                    onChange={(e) => ctrl.patchForm({ cwd: e.target.value })}
                    placeholder="${projectRoot}"
                    className="font-mono"
                  />
                </div>
              )}
              <div className="col-span-2 min-w-0 space-y-1.5">
                <FieldLabel
                  label={t('upstreamsForm.form.descLabel')}
                  tip={t('upstreamsForm.form.descTip')}
                />
                <Input
                  value={form.description}
                  onChange={(e) => ctrl.patchForm({ description: e.target.value })}
                  placeholder={t('upstreamsForm.form.descPlaceholder')}
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <FieldLabel
                  label={t('upstreamsForm.form.allowListLabel')}
                  tip={t('upstreamsForm.form.allowListTip')}
                />
                <Input
                  value={form.allowCsv}
                  onChange={(e) => ctrl.patchForm({ allowCsv: e.target.value })}
                  placeholder={t('upstreamsForm.form.allowListPlaceholder')}
                  className="font-mono"
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <FieldLabel
                  label={t('upstreamsForm.form.denyListLabel')}
                  tip={t('upstreamsForm.form.denyListTip')}
                />
                <Input
                  value={form.denyCsv}
                  onChange={(e) => ctrl.patchForm({ denyCsv: e.target.value })}
                  placeholder="drop_*, delete_*"
                  className="font-mono"
                />
              </div>
            </div>

            {form.transport !== 'stdio' && form.managedEnabled && (
              <div className="space-y-2.5 border-t border-border/75 pt-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[0.6875rem] font-medium text-ink-3">
                    {t('upstreamsForm.form.managedParamsTitle')}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      void copyWithToast(
                        SERVICE_DATA_DIR_PLACEHOLDER,
                        t('upstreamsForm.form.copiedVarToast', {
                          var: SERVICE_DATA_DIR_PLACEHOLDER,
                        }),
                      )
                    }
                    title={t('upstreamsForm.form.copyDataDirTip')}
                    className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[2px] font-mono text-[0.65625rem] text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                  >
                    <Copy className="size-2.5 shrink-0" />
                    <span>{SERVICE_DATA_DIR_PLACEHOLDER}</span>
                  </button>
                </div>

                {form.managedRuntime !== 'docker' && (
                  <div className="space-y-1.5">
                    <FieldLabel
                      label={t('upstreamsForm.form.cwdLabel')}
                      tip={t('upstreamsForm.form.cwdManagedTip')}
                    />
                    <Input
                      value={form.managedCwd}
                      onChange={(e) => ctrl.patchForm({ managedCwd: e.target.value })}
                      placeholder={SERVICE_DATA_DIR_PLACEHOLDER}
                      className="font-mono"
                    />
                  </div>
                )}

                {form.managedRuntime === 'docker' && form.managedDockerMode === 'managed' && (
                  <>
                    <div className="space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.form.dockerNetworkLabel')}
                        tip={t('upstreamsForm.form.dockerNetworkTip')}
                      />
                      <Input
                        value={form.managedDockerNetworkMode}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerNetworkMode: e.target.value })
                        }
                        placeholder={t('upstreamsForm.form.dockerNetworkPlaceholder')}
                        className="font-mono"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <FieldLabel
                        label={t('upstreamsForm.form.dockerCmdLabel')}
                        tip={t('upstreamsForm.form.dockerCmdTip')}
                      />
                      <Textarea
                        rows={2}
                        value={form.managedDockerExtraArgsText}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerExtraArgsText: e.target.value })
                        }
                        placeholder={'--port\n3000'}
                        className="min-h-[3.5rem] font-mono"
                      />
                    </div>
                  </>
                )}

                {form.managedRuntime === 'docker' && form.managedDockerMode === 'compose' && (
                  <div className="space-y-1.5">
                    <FieldLabel
                      label={t('upstreamsForm.form.composeServicesLabel')}
                      tip={t('upstreamsForm.form.composeServicesTip')}
                    />
                    <Input
                      value={form.managedDockerComposeServicesText}
                      onChange={(e) =>
                        ctrl.patchForm({ managedDockerComposeServicesText: e.target.value })
                      }
                      placeholder={t('upstreamsForm.form.composeServicesPlaceholder')}
                      className="font-mono"
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <FieldLabel
                    label={t('upstreamsForm.form.readyUrlLabel')}
                    tip={t('upstreamsForm.form.readyUrlTip')}
                  />
                  <Input
                    value={form.managedReadyUrl}
                    error={Boolean(errors.managedReadyUrl)}
                    onChange={(e) => {
                      ctrl.patchForm({ managedReadyUrl: e.target.value });
                      ctrl.patchErrors({ managedReadyUrl: null });
                    }}
                    placeholder={t('upstreamsForm.form.readyUrlPlaceholder')}
                    className="font-mono"
                  />
                  <FieldError message={errors.managedReadyUrl} />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1.5">
                    <FieldLabel
                      label={t('upstreamsForm.form.startTimeoutLabel')}
                      tip={t('upstreamsForm.form.startTimeoutTip')}
                    />
                    <Input
                      type="number"
                      min={1}
                      max={600}
                      value={form.managedStartTimeoutSec}
                      onChange={(e) => ctrl.handleManagedStartTimeoutChange(e.target.value)}
                      className="font-mono tabular-nums"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <FieldLabel
                      label={t('upstreamsForm.form.stopGraceLabel')}
                      tip={t('upstreamsForm.form.stopGraceTip')}
                    />
                    <Input
                      type="number"
                      min={1}
                      max={120}
                      value={form.managedStopGraceSec}
                      onChange={(e) => ctrl.patchForm({ managedStopGraceSec: e.target.value })}
                      className="font-mono tabular-nums"
                    />
                  </div>
                </div>

                <div className="flex items-center justify-between gap-3 pt-0.5">
                  <div className="flex items-center gap-2">
                    <DesktopSwitch
                      checked={form.managedAutoRestart}
                      onCheckedChange={(checked) => ctrl.patchForm({ managedAutoRestart: checked })}
                      ariaLabel={t('upstreamsForm.form.autoRestartAria')}
                    />
                    <span className="text-[0.71875rem] text-foreground">
                      {t('upstreamsForm.form.autoRestartLabel')}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[0.6875rem] text-ink-3">
                      {t('upstreamsForm.form.maxRestartsPrefix')}
                    </span>
                    <Input
                      type="number"
                      min={0}
                      max={20}
                      disabled={!form.managedAutoRestart}
                      value={form.managedMaxRestarts}
                      onChange={(e) => ctrl.patchForm({ managedMaxRestarts: e.target.value })}
                      className="h-7 w-16 text-right font-mono tabular-nums"
                    />
                    <span className="text-[0.6875rem] text-ink-3">
                      {t('upstreamsForm.form.maxRestartsSuffix')}
                    </span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Enable toggle in edit mode */}
      {isEdit && (
        <div
          data-testid="edit-service-enabled-row"
          className="flex items-center justify-between gap-3 border-t border-border/80 pt-3"
        >
          <FieldLabel
            label={t('upstreamsForm.form.enableServiceLabel')}
            tip={t('upstreamsForm.form.enableServiceTip')}
          />
          <DesktopSwitch
            checked={form.enabled}
            onCheckedChange={(v) => ctrl.patchForm({ enabled: v })}
            ariaLabel={t('upstreamsForm.form.enableServiceLabel')}
          />
        </div>
      )}
    </>
  );
}
