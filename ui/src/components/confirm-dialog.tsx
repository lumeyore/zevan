import type React from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/overlays';

interface ConfirmDialogProps {
  // 弹窗开启状态
  open: boolean;
  // 状态变更回调
  onOpenChange: (open: boolean) => void;
  // 弹窗标题文本
  title: React.ReactNode;
  // 弹窗说明文本
  description: React.ReactNode;
  // 确认按钮文案
  confirmText: string;
  // 取消按钮文案
  cancelText?: string;
  // 提交中按钮文案
  busyText?: string;
  // 提交执行中状态
  busy?: boolean;
  // 高危按钮样式标记
  destructive?: boolean;
  // 确认提交回调
  onConfirm: () => void | Promise<void>;
}

/** 渲染二次确认弹窗 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmText,
  cancelText = '取消',
  busyText = '处理中…',
  busy = false,
  destructive = true,
  onConfirm,
}: ConfirmDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        // 提交中禁止关闭弹窗
        if (!nextOpen && busy) return;
        onOpenChange(nextOpen);
      }}
    >
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogFooter className="pt-3">
          <Button variant="outline" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>
            {cancelText}
          </Button>
          <Button
            variant={destructive ? 'destructive' : 'default'}
            size="sm"
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            {busy ? busyText : confirmText}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
