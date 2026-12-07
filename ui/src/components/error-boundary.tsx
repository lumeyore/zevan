import { ArrowsClockwise, WarningCircle } from '@phosphor-icons/react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Button } from '@/components/ui/button';

export interface AppErrorBoundaryProps {
  // 应用根节点子元素
  children: ReactNode;
}

interface AppErrorBoundaryState {
  // 捕获到的渲染异常
  error: Error | null;
  // 组件调用栈文本
  componentStack: string | null;
  // 复制错误详情后的短暂确认态
  copied: boolean;
}

export interface SectionErrorBoundaryProps {
  // 局部降级卡片标题
  title?: string;
  // 变更时自动清空异常并恢复渲染的重置键
  resetKey?: string | number | null;
  // 受保护区域子元素
  children: ReactNode;
}

interface SectionErrorBoundaryState {
  // 捕获到的局部渲染异常
  error: Error | null;
}

/** 组装可供复制排查的错误详情文本 */
export function formatErrorBoundaryDetails(error: Error, componentStack?: string | null): string {
  const parts = [`${error.name || 'Error'}: ${error.message || '未知界面异常'}`];
  if (error.stack) {
    parts.push(error.stack.trim());
  }
  if (componentStack?.trim()) {
    parts.push(`Component stack:${componentStack.trimEnd()}`);
  }
  return parts.join('\n\n');
}

/** 顶层应用错误边界，发生未捕获异常时展示克制恢复卡片 */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = { error: null, componentStack: null, copied: false };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error, componentStack: null, copied: false };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null });
    console.error('[Zevan] AppErrorBoundary caught error:', error, info);
  }

  override componentWillUnmount() {
    if (this.copyTimer) {
      clearTimeout(this.copyTimer);
      this.copyTimer = null;
    }
  }

  private handleReload = () => {
    window.location.reload();
  };

  private handleCopy = async () => {
    const { error, componentStack } = this.state;
    if (!error) return;
    const text = formatErrorBoundaryDetails(error, componentStack);
    try {
      await navigator.clipboard.writeText(text);
      this.setState({ copied: true });
      if (this.copyTimer) {
        clearTimeout(this.copyTimer);
      }
      this.copyTimer = setTimeout(() => {
        this.setState({ copied: false });
      }, 1800);
    } catch {
      // 忽略剪贴板不可用环境下的复制失败
    }
  };

  override render() {
    const { error, copied } = this.state;
    if (!error) {
      return this.props.children;
    }

    return (
      <div className="flex min-h-screen w-full items-center justify-center bg-background p-6 text-foreground">
        <div
          role="alert"
          className="w-full max-w-md space-y-4 rounded-[11px] border border-border bg-card p-6 shadow-sm"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-destructive/25 bg-destructive/10 text-destructive">
              <WarningCircle className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <h1 className="text-[0.9375rem] font-semibold text-foreground">界面遇到未预期异常</h1>
              <p className="text-[0.78125rem] leading-relaxed text-ink-2">
                当前界面已暂停渲染以保护状态，可尝试重新加载或复制错误信息用于排查。
              </p>
            </div>
          </div>

          <pre className="max-h-32 overflow-auto rounded-[8px] border border-border bg-card-subtle px-3 py-2 font-mono text-[0.71875rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-all">
            {error.message || '未知界面异常'}
          </pre>

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void this.handleCopy()}
            >
              <CopyStateIcon copied={copied} className="size-3.5" />
              {copied ? '已复制' : '复制错误信息'}
            </Button>
            <Button type="button" size="sm" onClick={this.handleReload}>
              <ArrowsClockwise className="size-3.5" />
              重新加载
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

/** 局部视图错误边界，隔离单页或画布异常并支持就地重试 */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  constructor(props: SectionErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): SectionErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Zevan] SectionErrorBoundary caught error:', error, info);
  }

  override componentDidUpdate(prevProps: SectionErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  handleRetry = () => {
    this.setState({ error: null });
  };

  override render() {
    const { error } = this.state;
    if (!error) {
      return this.props.children;
    }

    const title = this.props.title || '当前视图';
    return (
      <div
        role="alert"
        className="flex flex-col gap-3 rounded-[11px] border border-border bg-card p-5 text-foreground"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2.5">
            <span className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-destructive/25 bg-destructive/10 text-destructive">
              <WarningCircle className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <h2 className="text-[0.84375rem] font-semibold text-foreground">
                {title}暂时无法显示
              </h2>
              <p className="text-[0.75rem] leading-relaxed text-ink-2">
                {error.message || '渲染过程中发生未预期异常'}
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="outline"
            size="xs"
            onClick={this.handleRetry}
            className="shrink-0"
          >
            <ArrowsClockwise className="size-3.5" />
            重试
          </Button>
        </div>
      </div>
    );
  }
}
