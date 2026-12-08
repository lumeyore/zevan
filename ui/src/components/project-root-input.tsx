import { FolderOpen } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useI18n } from '@/lib/i18n';
import { isTauriDesktop, pickProjectDirectory } from '@/lib/tauri';
import { cn } from '@/lib/utils';

export interface ProjectRootInputProps {
  // Current project root directory value
  value: string;
  // Activate error red border
  error?: boolean;
  // Value change callback after typing or folder selection
  onChange: (nextRoot: string) => void;
  // Additional callback invoked after native folder picker confirms
  onPicked?: (pickedRoot: string) => void;
  // Input placeholder text
  placeholder?: string;
  // Extra class name for the input element
  inputClassName?: string;
  // Disable input and folder selection
  disabled?: boolean;
}

/** Project root directory input with native folder picker button on desktop */
export function ProjectRootInput({
  value,
  error,
  onChange,
  onPicked,
  placeholder = 'D:/Projects/my-app',
  inputClassName,
  disabled,
}: ProjectRootInputProps) {
  const { t } = useI18n();
  const isDesktop = isTauriDesktop();
  const [picking, setPicking] = useState(false);
  const pickingRef = useRef(false);
  const mountedRef = useRef(true);
  const onChangeRef = useRef(onChange);
  const onPickedRef = useRef(onPicked);
  onChangeRef.current = onChange;
  onPickedRef.current = onPicked;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handlePick = async () => {
    if (disabled || pickingRef.current) return;
    pickingRef.current = true;
    setPicking(true);
    try {
      const picked = await pickProjectDirectory(value);
      if (!mountedRef.current || !picked) return;
      onChangeRef.current(picked);
      onPickedRef.current?.(picked);
    } finally {
      pickingRef.current = false;
      if (mountedRef.current) {
        setPicking(false);
      }
    }
  };

  if (!isDesktop) {
    return (
      <Input
        value={value}
        error={error}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn('font-mono', inputClassName)}
      />
    );
  }

  return (
    <div className="flex min-w-0 items-center gap-1.5">
      <Input
        value={value}
        error={error}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={cn('min-w-0 flex-1 font-mono', inputClassName)}
      />
      <Button
        type="button"
        variant="outline"
        disabled={disabled || picking}
        onClick={() => void handlePick()}
        title={t('projects.form.browseFolderTitle')}
        className="h-8 shrink-0 rounded-[8px] px-2.5 text-[0.75rem]"
      >
        <FolderOpen className="size-3.5 shrink-0" />
        <span>{t('projects.form.browseFolder')}</span>
      </Button>
    </div>
  );
}
