import { ListBullets, TerminalWindow, X } from '@phosphor-icons/react';
import { type ClipboardEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { Tooltip } from '@/components/motion/tooltip';
import { FieldError, Input, Textarea } from '@/components/ui/input';
import { FieldLabel, SHEET_GHOST_ACTION } from '@/components/upstream-sheet-fields';
import { useI18n } from '@/lib/i18n';
import {
  formatCommandChipDisplay,
  formatCommandLine,
  hasMultilineCommandArgs,
  splitCommandLine,
} from '@/lib/upstream-command';
import { cn } from '@/lib/utils';

export interface CommandLineInputProps {
  label: string;
  tip?: string;
  required?: boolean;
  command: string;
  args: string[];
  placeholder: string;
  commandPlaceholder?: string;
  multilineArgsPlaceholder?: string;
  error?: string | null;
  extraHeaderActions?: ReactNode;
  onPasteJson?: (e: ClipboardEvent<HTMLInputElement>) => void;
  onChange: (nextCommand: string, nextArgs: string[]) => void;
}

/** Serialize command and argument state to detect external sync updates */
function serializeCommandKey(command: string, args: readonly string[]): string {
  return JSON.stringify([command, args]);
}

/** Render single-line auto-splitting command input with on-demand multiline argument editor */
export function CommandLineInput({
  label,
  tip,
  required = false,
  command,
  args,
  placeholder,
  commandPlaceholder = 'npx',
  multilineArgsPlaceholder = '-y\n@scope/mcp-server',
  error,
  extraHeaderActions,
  onPasteJson,
  onChange,
}: CommandLineInputProps) {
  const { t } = useI18n();
  const lockedMultiline = hasMultilineCommandArgs(command, args);
  const [multiline, setMultiline] = useState(lockedMultiline);
  const effectiveMultiline = multiline || lockedMultiline;

  const [draftLine, setDraftLine] = useState(() => formatCommandLine(command, args));
  const [draftArgsText, setDraftArgsText] = useState(() => args.join('\n'));
  const lastEmittedKeyRef = useRef(serializeCommandKey(command, args));

  useEffect(() => {
    const incomingKey = serializeCommandKey(command, args);
    if (incomingKey === lastEmittedKeyRef.current) return;
    lastEmittedKeyRef.current = incomingKey;
    setDraftLine(formatCommandLine(command, args));
    setDraftArgsText(args.join('\n'));
    if (hasMultilineCommandArgs(command, args)) {
      setMultiline(true);
    }
  }, [command, args]);

  const emitChange = (nextCmd: string, nextArgs: string[]) => {
    lastEmittedKeyRef.current = serializeCommandKey(nextCmd, nextArgs);
    onChange(nextCmd, nextArgs);
  };

  const handleSingleLineChange = (raw: string) => {
    setDraftLine(raw);
    const parsed = splitCommandLine(raw);
    setDraftArgsText(parsed.args.join('\n'));
    emitChange(parsed.command, parsed.args);
  };

  const handleRemoveArg = (removeIdx: number) => {
    const nextArgs = args.filter((_, idx) => idx !== removeIdx);
    const nextLine = formatCommandLine(command, nextArgs);
    setDraftLine(nextLine);
    setDraftArgsText(nextArgs.join('\n'));
    emitChange(command, nextArgs);
  };

  const enterMultiline = () => {
    setDraftArgsText(args.join('\n'));
    setMultiline(true);
  };

  const handleSwitchMode = () => {
    if (lockedMultiline) return;
    if (effectiveMultiline) {
      setDraftLine(formatCommandLine(command, args));
      setMultiline(false);
    } else {
      enterMultiline();
    }
  };

  const modeToggleBtn = (
    <button
      type="button"
      disabled={lockedMultiline}
      onClick={handleSwitchMode}
      className={cn(
        SHEET_GHOST_ACTION,
        'h-5.5',
        lockedMultiline && 'opacity-55 cursor-not-allowed',
      )}
    >
      {effectiveMultiline ? (
        <>
          <TerminalWindow className="size-3" />
          <span>{t('upstreamsForm.cmd.singleLine')}</span>
        </>
      ) : (
        <>
          <ListBullets className="size-3" />
          <span>{t('upstreamsForm.cmd.multiLine')}</span>
        </>
      )}
    </button>
  );

  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <FieldLabel label={label} required={required} tip={tip} />
        <div className="flex shrink-0 items-center gap-1.5">
          {extraHeaderActions}
          {lockedMultiline ? (
            <Tooltip content={t('upstreamsForm.cmd.lockedMultilineTip')} side="top">
              {modeToggleBtn}
            </Tooltip>
          ) : (
            modeToggleBtn
          )}
        </div>
      </div>

      {!effectiveMultiline ? (
        <>
          <Input
            value={draftLine}
            error={Boolean(error)}
            onPaste={onPasteJson}
            onChange={(e) => handleSingleLineChange(e.target.value)}
            placeholder={placeholder}
            className="font-mono"
          />
          {command.trim() !== '' && args.length > 0 && (
            <div
              data-testid="command-arg-chips"
              className="flex min-w-0 flex-wrap items-center gap-1 pt-0.5"
            >
              <button
                type="button"
                data-command-chip="cmd"
                title={t('upstreamsForm.cmd.chipCmdTip', { command })}
                onClick={enterMultiline}
                className="inline-flex min-h-[22px] max-w-full min-w-0 items-center rounded-[5px] border border-border-strong bg-secondary/85 px-1.5 py-[2px] text-left font-mono text-[0.6875rem] font-medium text-foreground transition-colors hover:border-ring/35 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
              >
                <span className="min-w-0 truncate">{formatCommandChipDisplay(command)}</span>
              </button>
              {(() => {
                const seen = new Map<string, number>();
                return args.map((arg, idx) => {
                  const occ = (seen.get(arg) ?? 0) + 1;
                  seen.set(arg, occ);
                  const displayArg = arg === '' ? '""' : formatCommandChipDisplay(arg);
                  return (
                    <span
                      key={`${arg}#${occ}`}
                      data-command-chip="arg"
                      className="inline-flex min-h-[22px] max-w-full min-w-0 items-center gap-0.5 rounded-[5px] border border-border bg-card-subtle py-[2px] pl-1.5 pr-0.5 font-mono text-[0.6875rem] text-ink-2"
                    >
                      <button
                        type="button"
                        title={t('upstreamsForm.cmd.chipArgTip', { arg: arg === '' ? '""' : arg })}
                        onClick={enterMultiline}
                        className="min-w-0 truncate rounded-[3px] text-left transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/35 cursor-pointer"
                      >
                        {displayArg}
                      </button>
                      <button
                        type="button"
                        aria-label={t('upstreamsForm.cmd.removeArgAria', {
                          arg: arg || t('upstreamsForm.cmd.emptyStringLabel'),
                        })}
                        onClick={() => handleRemoveArg(idx)}
                        className="grid size-4 shrink-0 place-items-center rounded-[4px] text-ink-3 transition-colors hover:bg-surface-hover hover:text-foreground cursor-pointer"
                      >
                        <X className="size-2.5" />
                      </button>
                    </span>
                  );
                });
              })()}
            </div>
          )}
        </>
      ) : (
        <div className="space-y-2 rounded-[8px] border border-border bg-card-subtle/45 p-2.5">
          <div className="space-y-1">
            <span className="block text-[0.6875rem] font-medium text-ink-3">
              {t('upstreamsForm.cmd.executableLabel')}
            </span>
            <Input
              value={command}
              error={Boolean(error)}
              onPaste={onPasteJson}
              onChange={(e) => {
                const nextCmd = e.target.value;
                setDraftLine(formatCommandLine(nextCmd, args));
                emitChange(nextCmd, args);
              }}
              placeholder={commandPlaceholder}
              className="h-7.5 bg-card font-mono text-[0.75rem]"
            />
          </div>
          <div className="space-y-1">
            <span className="block text-[0.6875rem] font-medium text-ink-3">
              {t('upstreamsForm.cmd.argsPerLineLabel')}
            </span>
            <Textarea
              rows={3}
              value={draftArgsText}
              onChange={(e) => {
                const nextRaw = e.target.value;
                setDraftArgsText(nextRaw);
                const nextArgs = nextRaw
                  .split(/\r?\n/)
                  .map((s) => s.trim())
                  .filter(Boolean);
                setDraftLine(formatCommandLine(command, nextArgs));
                emitChange(command, nextArgs);
              }}
              placeholder={multilineArgsPlaceholder}
              className="min-h-[4rem] bg-card font-mono text-[0.75rem]"
            />
          </div>
        </div>
      )}

      <FieldError message={error} />
    </div>
  );
}
