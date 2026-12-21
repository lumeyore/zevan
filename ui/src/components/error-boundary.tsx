import { ArrowsClockwise, WarningCircle } from '@phosphor-icons/react';
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { CopyStateIcon } from '@/components/copy-state-icon';
import { Button } from '@/components/ui/button';
import { subscribeLocaleStore, translate } from '@/lib/locale-store';

export interface AppErrorBoundaryProps {
  // Application root children
  children: ReactNode;
}

interface AppErrorBoundaryState {
  // Captured rendering error
  error: Error | null;
  // Component stack trace text
  componentStack: string | null;
  // Brief confirmation state after copying error details
  copied: boolean;
}

export interface SectionErrorBoundaryProps {
  // Local fallback card title
  title?: string;
  // Reset key that clears the error and recovers rendering when changed
  resetKey?: string | number | null;
  // Protected region children
  children: ReactNode;
}

interface SectionErrorBoundaryState {
  // Captured local rendering error
  error: Error | null;
}

/** Formats error details suitable for copying and troubleshooting. */
export function formatErrorBoundaryDetails(error: Error, componentStack?: string | null): string {
  const parts = [
    `${error.name || 'Error'}: ${error.message || translate('errorBoundary.unknownError')}`,
  ];
  if (error.stack) {
    parts.push(error.stack.trim());
  }
  if (componentStack?.trim()) {
    parts.push(`Component stack:${componentStack.trimEnd()}`);
  }
  return parts.join('\n\n');
}

/** Top-level application error boundary displaying a clean recovery card on uncaught errors */
export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  private copyTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeLocale: (() => void) | null = null;

  constructor(props: AppErrorBoundaryProps) {
    super(props);
    this.state = { error: null, componentStack: null, copied: false };
  }

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error, componentStack: null, copied: false };
  }

  override componentDidMount() {
    this.unsubscribeLocale = subscribeLocaleStore(() => {
      if (this.state.error) {
        this.forceUpdate();
      }
    });
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack ?? null });
    console.error('[Zevan] AppErrorBoundary caught error:', error, info);
  }

  override componentWillUnmount() {
    this.unsubscribeLocale?.();
    this.unsubscribeLocale = null;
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
      // Ignore copy failures when clipboard access is unavailable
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
          className="w-full max-w-md space-y-4 rounded-[11px] border border-border bg-card p-6 shadow-none"
        >
          <div className="flex items-start gap-3">
            <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-destructive/25 bg-destructive/10 text-destructive">
              <WarningCircle className="size-4" />
            </span>
            <div className="min-w-0 space-y-1">
              <h1 className="text-[0.9375rem] font-semibold text-foreground">
                {translate('errorBoundary.appTitle')}
              </h1>
              <p className="text-[0.78125rem] leading-relaxed text-ink-2">
                {translate('errorBoundary.appDesc')}
              </p>
            </div>
          </div>

          <pre className="max-h-32 overflow-auto rounded-[8px] border border-border bg-card-subtle px-3 py-2 font-mono text-[0.71875rem] leading-relaxed text-ink-2 whitespace-pre-wrap break-all">
            {error.message || translate('errorBoundary.unknownError')}
          </pre>

          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void this.handleCopy()}
            >
              <CopyStateIcon copied={copied} className="size-3.5" />
              {copied ? translate('common.copied') : translate('errorBoundary.copyDetails')}
            </Button>
            <Button type="button" size="sm" onClick={this.handleReload}>
              <ArrowsClockwise className="size-3.5" />
              {translate('errorBoundary.reload')}
            </Button>
          </div>
        </div>
      </div>
    );
  }
}

/** Local view error boundary isolating single-page or canvas crashes with in-place retry */
export class SectionErrorBoundary extends Component<
  SectionErrorBoundaryProps,
  SectionErrorBoundaryState
> {
  private unsubscribeLocale: (() => void) | null = null;

  constructor(props: SectionErrorBoundaryProps) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error): SectionErrorBoundaryState {
    return { error };
  }

  override componentDidMount() {
    this.unsubscribeLocale = subscribeLocaleStore(() => {
      if (this.state.error) {
        this.forceUpdate();
      }
    });
  }

  override componentWillUnmount() {
    this.unsubscribeLocale?.();
    this.unsubscribeLocale = null;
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

    const title = this.props.title || translate('errorBoundary.defaultSectionTitle');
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
                {translate('errorBoundary.sectionUnavailable', { title })}
              </h2>
              <p className="text-[0.75rem] leading-relaxed text-ink-2">
                {error.message || translate('errorBoundary.sectionUnknownError')}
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
            {translate('common.retry')}
          </Button>
        </div>
      </div>
    );
  }
}
