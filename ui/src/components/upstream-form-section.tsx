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
import { copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

/** 渲染上游抽屉的表单配置主体 */
export function UpstreamFormSection({
  ctrl,
  isDark,
}: {
  ctrl: UpstreamSheetController;
  isDark: boolean;
}) {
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
      <span>显示别名</span>
    </button>
  );

  const aliasFieldBlock = ctrl.aliasExpanded ? (
    <div data-testid="alias-field-row" className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <FieldLabel label="显示别名" tip="仅用于界面展示的友好名称，不影响工具名前缀" />
        {!form.title.trim() && (
          <button
            type="button"
            aria-label="收起显示别名"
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
        placeholder="可选，如 本地文档检索"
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
              label="启动命令"
              required
              tip="支持单行命令自动拆参或粘贴 mcpServers JSON，含引号与空格路径可无损转换"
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
              label="环境变量"
              tip="支持粘贴多行 .env（KEY=VAL）或 JSON 对象；${env:变量} 模板引用始终明文可见"
              addButtonLabel="添加环境变量"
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
                label="空闲休眠"
                tip="STDIO 由 Zevan 本机托管：空闲超时后自动停止进程释放资源，下次调用自动唤醒"
              />
              <span className="inline-flex shrink-0 items-center rounded-[5px] bg-status-soft px-1.5 py-[2px] text-[0.65625rem] leading-none font-medium text-status-ink">
                由 Zevan 本机托管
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
                  label="服务 URL"
                  required
                  tip="支持直接粘贴标准 mcpServers JSON 自动拆填"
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
              label="HTTP Headers"
              tip="支持粘贴多行 Key: Value 或 JSON 对象；${env:变量} 模板引用始终明文可见"
              addButtonLabel="添加 Header"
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

      {/* 客户端可见范围 */}
      <div className="min-w-0 space-y-2 border-t border-border/80 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel
            label="客户端可见范围"
            tip="按客户端身份隔离工具目录与调用；身份优先级：令牌绑定客户端 > 令牌名称 > 握手 clientInfo"
          />
          {form.agentMode === 'only' && form.selectedAgents.length > 0 && (
            <span className="rounded-[5px] bg-secondary px-1.5 py-[1px] text-[0.65625rem] font-medium tabular-nums text-ink-2">
              已选 {form.selectedAgents.length} 项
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

      {/* 唯一统一折叠栏：高级设置 */}
      <div data-testid="unified-advanced-section" className="border-t border-border/80 pt-3">
        <button
          type="button"
          aria-expanded={ctrl.formAdvancedOpen}
          onClick={ctrl.toggleFormAdvanced}
          className="flex w-full items-center justify-between gap-2 rounded-[6px] py-0.5 text-[0.75rem] font-medium text-ink-2 transition-colors hover:text-foreground cursor-pointer"
        >
          <span className="shrink-0">高级设置</span>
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
                  <FieldLabel label="复用范围" tip="自动 / 按会话独占 / 按项目复用 / 全局共享" />
                  <Select value={form.share} onValueChange={(v) => ctrl.patchForm({ share: v })}>
                    <SelectTrigger>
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
                className={cn('min-w-0 space-y-1.5', form.transport !== 'stdio' && 'col-span-2')}
              >
                <FieldLabel label="超时（秒）" tip="子进程启动或 MCP 握手的最长等待秒数" />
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
                    label="工作目录"
                    tip="子进程目录，支持 ${projectRoot} 与 ${project}"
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
                <FieldLabel label="用途说明" tip="简述该服务核心能力，自动项目路由将优先展示" />
                <Input
                  value={form.description}
                  onChange={(e) => ctrl.patchForm({ description: e.target.value })}
                  placeholder="选填：一句话说明服务用途"
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <FieldLabel label="工具白名单" tip="支持通配符 *，留空放行全部" />
                <Input
                  value={form.allowCsv}
                  onChange={(e) => ctrl.patchForm({ allowCsv: e.target.value })}
                  placeholder="留空放行全部"
                  className="font-mono"
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <FieldLabel label="工具黑名单" tip="支持通配符 *，黑名单优先于白名单" />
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
                  <span className="text-[0.6875rem] font-medium text-ink-3">托管运行参数</span>
                  <button
                    type="button"
                    onClick={() =>
                      void copyWithToast(
                        SERVICE_DATA_DIR_PLACEHOLDER,
                        `已复制 ${SERVICE_DATA_DIR_PLACEHOLDER} 变量`,
                      )
                    }
                    title="点击复制服务数据目录模板变量"
                    className="inline-flex items-center gap-1 rounded-[5px] border border-border bg-card-subtle px-1.5 py-[2px] font-mono text-[0.65625rem] text-ink-2 transition-colors hover:border-border-strong hover:text-foreground cursor-pointer"
                  >
                    <Copy className="size-2.5 shrink-0" />
                    <span>{SERVICE_DATA_DIR_PLACEHOLDER}</span>
                  </button>
                </div>

                {form.managedRuntime !== 'docker' && (
                  <div className="space-y-1.5">
                    <FieldLabel label="工作目录" tip="支持 ${projectRoot} 与 ${serviceDataDir}" />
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
                        label="容器网络模式"
                        tip="映射至 Docker HostConfig.NetworkMode，留空使用默认网络"
                      />
                      <Input
                        value={form.managedDockerNetworkMode}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerNetworkMode: e.target.value })
                        }
                        placeholder="可选，如 bridge / host / my-net"
                        className="font-mono"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <FieldLabel
                        label="容器启动参数（Cmd）"
                        tip="每行一个参数，覆盖容器默认启动命令 Cmd（位于镜像名之后）"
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
                      label="Compose 子服务"
                      tip="留空默认启停编排内全部服务；填写服务名可仅控制部分子服务"
                    />
                    <Input
                      value={form.managedDockerComposeServicesText}
                      onChange={(e) =>
                        ctrl.patchForm({ managedDockerComposeServicesText: e.target.value })
                      }
                      placeholder="可选，空格或逗号分隔，留空启停全部服务"
                      className="font-mono"
                    />
                  </div>
                )}

                <div className="space-y-1.5">
                  <FieldLabel
                    label="就绪探测 URL"
                    tip="留空默认探测服务 URL；若服务提供独立健康检查接口可在此填写"
                  />
                  <Input
                    value={form.managedReadyUrl}
                    error={Boolean(errors.managedReadyUrl)}
                    onChange={(e) => {
                      ctrl.patchForm({ managedReadyUrl: e.target.value });
                      ctrl.patchErrors({ managedReadyUrl: null });
                    }}
                    placeholder="可选，如 http://127.0.0.1:8080/health"
                    className="font-mono"
                  />
                  <FieldError message={errors.managedReadyUrl} />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div className="space-y-1.5">
                    <FieldLabel label="启动超时（秒）" tip="范围 1–600，默认 30" />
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
                    <FieldLabel label="优雅停止（秒）" tip="范围 1–120，默认 5" />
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
                      ariaLabel="切换异常自动重启"
                    />
                    <span className="text-[0.71875rem] text-foreground">异常自动重启</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-[0.6875rem] text-ink-3">最多</span>
                    <Input
                      type="number"
                      min={0}
                      max={20}
                      disabled={!form.managedAutoRestart}
                      value={form.managedMaxRestarts}
                      onChange={(e) => ctrl.patchForm({ managedMaxRestarts: e.target.value })}
                      className="h-7 w-16 text-right font-mono tabular-nums"
                    />
                    <span className="text-[0.6875rem] text-ink-3">次</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 编辑态服务启用开关 */}
      {isEdit && (
        <div
          data-testid="edit-service-enabled-row"
          className="flex items-center justify-between gap-3 border-t border-border/80 pt-3"
        >
          <FieldLabel label="启用此服务" tip="停用后网关将停止并隐藏该服务的全部工具，配置仍保留" />
          <DesktopSwitch
            checked={form.enabled}
            onCheckedChange={(v) => ctrl.patchForm({ enabled: v })}
            ariaLabel="启用此服务"
          />
        </div>
      )}
    </>
  );
}
