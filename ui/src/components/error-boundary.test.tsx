import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  AppErrorBoundary,
  formatErrorBoundaryDetails,
  SectionErrorBoundary,
} from '@/components/error-boundary';

describe('AppErrorBoundary and SectionErrorBoundary', () => {
  it('renders children directly without extra wrapper when healthy', () => {
    const appHtml = renderToStaticMarkup(
      <AppErrorBoundary>
        <div data-ok="app">healthy</div>
      </AppErrorBoundary>,
    );
    expect(appHtml).toBe('<div data-ok="app">healthy</div>');

    const sectionHtml = renderToStaticMarkup(
      <SectionErrorBoundary title="路由拓扑视图" resetKey="overview">
        <section data-ok="section">canvas</section>
      </SectionErrorBoundary>,
    );
    expect(sectionHtml).toBe('<section data-ok="section">canvas</section>');
  });

  it('derives error state and renders restrained recovery card for AppErrorBoundary', () => {
    const err = new Error('render boom');
    const derived = AppErrorBoundary.getDerivedStateFromError(err);
    expect(derived.error).toBe(err);
    expect(derived.copied).toBe(false);

    const instance = new AppErrorBoundary({ children: <div>ok</div> });
    instance.state = derived;
    const html = renderToStaticMarkup(instance.render() as React.ReactElement);
    expect(html).toContain('界面遇到未预期异常');
    expect(html).toContain('render boom');
    expect(html).toContain('重新加载');
    expect(html).toContain('复制错误信息');
  });

  it('derives error state, renders retry card, and resets cleanly in SectionErrorBoundary', () => {
    const err = new Error('topology layout failed');
    const derived = SectionErrorBoundary.getDerivedStateFromError(err);
    expect(derived.error).toBe(err);

    const instance = new SectionErrorBoundary({
      title: '路由拓扑视图',
      resetKey: 'overview',
      children: <div>recovered</div>,
    });
    instance.state = derived;

    const fallbackHtml = renderToStaticMarkup(instance.render() as React.ReactElement);
    expect(fallbackHtml).toContain('路由拓扑视图暂时无法显示');
    expect(fallbackHtml).toContain('topology layout failed');
    expect(fallbackHtml).toContain('重试');

    // Simulate clicking retry or switching routes to recover normal subtree rendering
    let nextState = instance.state;
    instance.setState = ((updater: unknown) => {
      nextState =
        typeof updater === 'function'
          ? (updater as (s: typeof nextState) => typeof nextState)(nextState)
          : { ...nextState, ...(updater as Partial<typeof nextState>) };
      instance.state = nextState;
    }) as typeof instance.setState;

    instance.handleRetry();
    expect(instance.state.error).toBeNull();
    expect(renderToStaticMarkup(instance.render() as React.ReactElement)).toBe(
      '<div>recovered</div>',
    );

    // Verify resetKey change automatically clears error state
    const switched = new SectionErrorBoundary({
      title: '路由拓扑视图',
      resetKey: 'upstreams',
      children: <div>next tab</div>,
    });
    switched.state = { error: err };
    switched.setState = ((updater: unknown) => {
      const prev = switched.state;
      switched.state =
        typeof updater === 'function'
          ? (updater as (s: typeof prev) => typeof prev)(prev)
          : { ...prev, ...(updater as Partial<typeof prev>) };
    }) as typeof switched.setState;
    switched.componentDidUpdate({
      title: '路由拓扑视图',
      resetKey: 'overview',
      children: <div>recovered</div>,
    });
    expect(switched.state.error).toBeNull();
  });

  it('formats error details with message, stack, and component stack', () => {
    const err = new Error('sample failure');
    const details = formatErrorBoundaryDetails(err, '\n    at RouteTopology');
    expect(details).toContain('Error: sample failure');
    expect(details).toContain('Component stack:');
    expect(details).toContain('at RouteTopology');
  });
});
