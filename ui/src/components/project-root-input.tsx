import { FolderOpen } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { isTauriDesktop, pickProjectDirectory } from '@/lib/tauri';
import { cn } from '@/lib/utils';

export interface ProjectRootInputProps {
  // 当前项目根目录值
  value: string;
  // 激活错误态红框
  error?: boolean;
  // 输入或选完目录后的值变更回调
  onChange: (nextRoot: string) => void;
  // 系统目录选择器确认后的附加回调
  onPicked?: (pickedRoot: string) => void;
  // 输入框占位提示
  placeholder?: string;
  // 附加给输入框的类名
  inputClassName?: string;
  // 禁用输入与目录选择
  disabled?: boolean;
}

/** 项目根目录输入框，桌面端附带系统文件夹选择按钮 */
export function ProjectRootInput({
  value,
  error,
  onChange,
  onPicked,
  placeholder = 'D:/Projects/my-app',
  inputClassName,
  disabled,
}: ProjectRootInputProps) {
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
        title="打开系统文件夹选择器"
        className="h-8 shrink-0 rounded-[8px] px-2.5 text-[0.75rem]"
      >
        <FolderOpen className="size-3.5 shrink-0" />
        <span>选择目录</span>
      </Button>
    </div>
  );
}
