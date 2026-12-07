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
import { isTauriDesktop, pickComposeFiles } from '@/lib/tauri';
import { copyWithToast } from '@/lib/toast';
import { cn } from '@/lib/utils';

const DOCKER_MODE_OPTIONS: ReadonlyArray<{ value: DockerManagedMode; label: string }> = [
  { value: 'managed', label: '镜像托管' },
  { value: 'attach', label: '已有容器' },
  { value: 'compose', label: 'Compose 编排' },
];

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

/** 渲染 HTTP/SSE 托管进程与 Docker 容器配置区块 */
export function UpstreamManagedSection({ ctrl }: { ctrl: UpstreamSheetController }) {
  const { form, errors, isEdit, actions } = ctrl;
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
            label="由 Zevan 托管进程 / 容器"
            tip="开启后由 Zevan 自动拉起并托管本机进程或容器；远端地址或已由外部运行的服务保持关闭即可"
          />
        </div>
        <DesktopSwitch
          checked={form.managedEnabled}
          onCheckedChange={(checked) => {
            pendingScrollRef.current = checked;
            ctrl.patchForm({ managedEnabled: checked });
            actions.clearPreflight();
          }}
          ariaLabel="由 Zevan 托管进程或容器"
        />
      </div>

      {form.managedEnabled && (
        <div
          ref={panelRef}
          data-testid="remote-managed-panel"
          className="space-y-2.5 rounded-[9px] border border-border/85 bg-card-subtle/45 p-3"
        >
          {/* 第一行：运行环境与空闲休眠两列并排 */}
          <div className="grid grid-cols-2 items-start gap-2.5">
            <div className="min-w-0 space-y-1.5">
              <FieldLabel label="运行环境" />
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
                label="空闲休眠"
                tip="空闲超时后自动停止进程释放资源；常驻运行将在网关启动时拉起"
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

          {/* 第二行：启动命令或 Docker 镜像核心输入 */}
          {form.managedRuntime !== 'docker' ? (
            <CommandLineInput
              label="启动命令"
              required
              tip="支持整行输入或粘贴命令自动拆参，点击右侧可切换多行编辑"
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
                  label="容器接入"
                  tip="镜像托管：按镜像自动创建单容器；已有容器：仅对单个已创建容器执行启停；Compose 编排：整组多容器栈按需 up -d / stop（保留数据卷）。"
                />
                <RadioDotGroup
                  ariaLabel="Docker 容器接入模式"
                  value={form.managedDockerMode}
                  options={DOCKER_MODE_OPTIONS}
                  compact
                  onChange={ctrl.handleSwitchDockerMode}
                />
              </div>

              {form.managedDockerMode === 'managed' ? (
                <>
                  <div className="grid grid-cols-2 items-start gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel label="Docker 镜像" required />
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
                      <FieldLabel label="容器名称" tip="留空自动按服务名生成固定容器名" />
                      <Input
                        value={form.managedDockerContainerName}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerContainerName: e.target.value })
                        }
                        placeholder="可选，留空自动命名"
                        className="bg-card font-mono"
                      />
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel label="端口映射" tip="每行一条，建议绑定 127.0.0.1" />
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
                        label="数据卷挂载"
                        tip="支持 ${serviceDataDir}:/data 与 ${projectRoot}:/workspace"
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
                  <FieldLabel label="已有容器名称或 ID" required />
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
                        label="Compose 文件"
                        required
                        tip="每行一个 compose.yml 路径，支持多文件按顺序叠加覆盖"
                      />
                      {showDesktopFilePicker && (
                        <button
                          type="button"
                          data-testid="pick-compose-files-btn"
                          onClick={() => void handlePickComposeFiles()}
                          className={cn(SHEET_GHOST_ACTION, 'h-5.5 gap-0.5')}
                        >
                          <Plus className="size-3" />
                          <span>选择文件</span>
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
                        label="项目名称"
                        tip="对应 docker compose -p；留空时使用文件内 name 或所在目录名"
                      />
                      <Input
                        value={form.managedDockerComposeProject}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerComposeProject: e.target.value })
                        }
                        placeholder="留空自动识别"
                        className="bg-card font-mono"
                      />
                    </div>
                    <div className="min-w-0 space-y-1.5">
                      <FieldLabel
                        label="环境文件 (.env)"
                        tip="对应 --env-file；留空默认读取 compose 同目录的 .env"
                      />
                      <Input
                        value={form.managedDockerComposeEnvFile}
                        onChange={(e) =>
                          ctrl.patchForm({ managedDockerComposeEnvFile: e.target.value })
                        }
                        placeholder="可选，留空用默认 .env"
                        className="bg-card font-mono"
                      />
                    </div>
                  </div>
                </>
              )}
            </div>
          )}

          {/* 托管环境变量 */}
          {isDockerAttach ? (
            <p className="text-[0.6875rem] text-ink-3">
              绑定已有容器仅执行 start / stop，环境变量由容器自身管理
            </p>
          ) : isDockerCompose ? (
            <p className="text-[0.6875rem] text-ink-3">
              休眠仅执行 compose stop，不删除容器与数据卷；环境变量由编排文件与 .env 管理
            </p>
          ) : (
            <KeyValueRowsField
              label="托管环境变量"
              tip="注入托管进程或容器的环境变量，支持粘贴 .env 或 JSON，可用 ${serviceDataDir} 与 ${env:变量}"
              addButtonLabel="添加环境变量"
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

          {/* 环境预检与命令预览 */}
          <div className="space-y-2 border-t border-border/75 pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.71875rem] font-medium text-ink-2">
                环境预检与启动命令预览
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
                {actions.preflightLoading ? '预检中…' : '环境预检'}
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
                      ? '环境与启动参数可用'
                      : actions.preflightResult.error || '环境预检未通过'}
                  </span>
                  {actions.preflightResult.targetPort != null && (
                    <span className="rounded-[5px] border border-border bg-card px-1.5 py-[1px] font-mono text-[0.65625rem] tabular-nums text-ink-2">
                      端口 {actions.preflightResult.targetPort}{' '}
                      {actions.preflightResult.portAvailable === false ? '已被占用' : '空闲'}
                    </span>
                  )}
                </div>
                {actions.preflightResult.commandPreview && (
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[0.65625rem] text-ink-3">启动命令</span>
                      <button
                        type="button"
                        onClick={() =>
                          void copyWithToast(
                            actions.preflightResult?.commandPreview || '',
                            '已复制预检启动命令',
                          )
                        }
                        className="inline-flex items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[0.65625rem] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                      >
                        <Copy className="size-3" />
                        复制
                      </button>
                    </div>
                    <pre className="max-h-24 overflow-auto rounded-[6px] border border-border bg-card px-2 py-1.5 font-mono text-[0.6875rem] leading-relaxed text-foreground whitespace-pre-wrap break-all">
                      {actions.preflightResult.commandPreview}
                    </pre>
                  </div>
                )}
                {actions.preflightResult.stopCommandPreview && (
                  <div className="truncate font-mono text-[0.65625rem] text-ink-3">
                    休眠行为：{actions.preflightResult.stopCommandPreview}
                  </div>
                )}
                {actions.preflightResult.serviceDataDir && (
                  <div className="truncate font-mono text-[0.65625rem] text-ink-3">
                    数据目录：{actions.preflightResult.serviceDataDir}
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
