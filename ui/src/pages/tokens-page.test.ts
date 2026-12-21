import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLIENT_APPLY_SUCCESS_BUTTON_CLASS,
  CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
  type ClientApplyFlowState,
  createClientApplyFlowController,
  createClientApplyRecheckController,
  createInitialClientApplyFlowState,
  INITIAL_CLIENT_APPLY_FLOW_STATE,
  isClientApplyResultUnchanged,
  isClientApplySubmitDisabled,
  prepareClientApplyDialogState,
  UNCHANGED_CLIENT_APPLY_FLOW_STATE,
} from '@/components/client-apply-dialog';
import type { ClientSetupStatus, PreviewClientResult, previewClientSetup } from '@/lib/api';
import { OVERFLOW_CLIENT_PANEL_CLASS } from '@/pages/tokens-page';

function createMockClientStatus(overrides: Partial<ClientSetupStatus> = {}): ClientSetupStatus {
  const defaultPath = overrides.defaultPath ?? '/mock/.claude.json';
  return {
    client: 'claude-code',
    supported: true,
    defaultPath,
    candidatePaths: [defaultPath],
    fileExists: true,
    zevanConfigured: true,
    reusableOldMcps: [],
    pathStates: [
      {
        path: defaultPath,
        fileExists: true,
        zevanConfigured: true,
        reusableOldMcps: [],
      },
    ],
    ...overrides,
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('tokens-page client one-click apply dialog flow', () => {
  it('transitions idle -> loading -> success, prevents duplicate submits, and auto-closes after 600ms', async () => {
    vi.useFakeTimers();

    const states: ClientApplyFlowState[] = [];
    const controller = createClientApplyFlowController((next) => states.push(next));
    const deferred = createDeferred<{ unchanged: boolean }>();
    const execute = vi.fn(() => deferred.promise);
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAutoClose = vi.fn();

    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
    expect(isClientApplySubmitDisabled('idle')).toBe(false);

    const submitPromise = controller.submit({
      execute,
      onSuccess,
      onError,
      onAutoClose,
    });

    expect(controller.getState()).toEqual({
      applyState: 'loading',
      applyPhase: 'writing',
      lastResultUnchanged: false,
    });
    expect(isClientApplySubmitDisabled(controller.getState().applyState)).toBe(true);

    // Re-triggering while submitting does not issue duplicate requests
    await controller.submit({ execute, onSuccess, onError, onAutoClose });
    expect(execute).toHaveBeenCalledTimes(1);

    deferred.resolve({ unchanged: false });
    await submitPromise;

    expect(controller.getState()).toEqual({
      applyState: 'success',
      applyPhase: 'done',
      lastResultUnchanged: false,
    });
    expect(isClientApplySubmitDisabled(controller.getState().applyState)).toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    expect(onAutoClose).not.toHaveBeenCalled();

    // Re-triggering during success dwell window does not resubmit
    await controller.submit({ execute, onSuccess, onError, onAutoClose });
    expect(execute).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS - 1);
    expect(controller.getState().applyState).toBe('success');
    expect(onAutoClose).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onAutoClose).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
    expect(states.map((s) => s.applyState)).toEqual(['loading', 'success', 'idle']);
  });

  it('stays open without auto-closing when apply result indicates unchanged config', async () => {
    vi.useFakeTimers();

    expect(isClientApplyResultUnchanged({ unchanged: true })).toBe(true);
    expect(isClientApplyResultUnchanged({ unchanged: false })).toBe(false);
    expect(isClientApplyResultUnchanged({ unchanged: undefined })).toBe(false);
    expect(isClientApplyResultUnchanged({})).toBe(false);

    const states: ClientApplyFlowState[] = [];
    const controller = createClientApplyFlowController((next) => states.push(next));
    const execute = vi.fn(async () => ({ unchanged: true }));
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAutoClose = vi.fn();

    await controller.submit({
      execute,
      onSuccess,
      onError,
      onAutoClose,
    });

    expect(controller.getState()).toEqual({
      applyState: 'idle',
      applyPhase: 'unchanged',
      lastResultUnchanged: true,
    });
    expect(
      isClientApplySubmitDisabled(
        controller.getState().applyState,
        controller.getState().applyPhase,
      ),
    ).toBe(true);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();

    // Remains open without auto-closing even well past 600ms
    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS * 5);
    expect(onAutoClose).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual({
      applyState: 'idle',
      applyPhase: 'unchanged',
      lastResultUnchanged: true,
    });

    // Clicking again in already-synced state does not reissue request
    await controller.submit({ execute, onSuccess, onError, onAutoClose });
    expect(execute).toHaveBeenCalledTimes(1);

    // Changing config path or closing triggers cancel and restores submittable state
    controller.cancel();
    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
    expect(isClientApplySubmitDisabled('idle', 'idle')).toBe(false);
    expect(states.map((s) => s.applyPhase)).toEqual(['writing', 'unchanged', 'idle']);
  });

  it('uses soft light-green theme tokens with clear disabled opacity for success button', () => {
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).not.toContain('bg-emerald-600');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).not.toContain('text-white');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('bg-emerald-50');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('text-emerald-700');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('border-emerald-200');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('dark:bg-emerald-500/15');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('dark:text-emerald-300');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('dark:border-emerald-500/30');
    expect(CLIENT_APPLY_SUCCESS_BUTTON_CLASS).toContain('disabled:opacity-100');
  });

  it('widens overflow client preset panel to prevent label truncation on 3-column grid', () => {
    expect(OVERFLOW_CLIENT_PANEL_CLASS).toContain('w-[372px]');
    expect(OVERFLOW_CLIENT_PANEL_CLASS).toContain('max-w-[calc(100vw-2rem)]');
    expect(OVERFLOW_CLIENT_PANEL_CLASS).not.toContain('w-[336px]');
  });

  it('clears the auto-close timer on manual close so a reopened modal is not closed early', async () => {
    vi.useFakeTimers();

    const controller = createClientApplyFlowController(() => {});
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAutoClose = vi.fn();

    await controller.submit({
      execute: async () => ({ unchanged: false }),
      onSuccess,
      onError,
      onAutoClose,
    });

    expect(controller.getState()).toEqual({
      applyState: 'success',
      applyPhase: 'done',
      lastResultUnchanged: false,
    });

    // User manually closes dialog within the 600ms window
    vi.advanceTimersByTime(250);
    controller.cancel();
    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);

    // Even past the original 600ms mark, the cleared timer will not close a reopened dialog
    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS * 2);
    expect(onAutoClose).not.toHaveBeenCalled();
    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
  });

  it('clears pending timer and ignores in-flight completion on unmount dispose', async () => {
    vi.useFakeTimers();

    const onStateChange = vi.fn();
    const controller = createClientApplyFlowController(onStateChange);
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAutoClose = vi.fn();

    await controller.submit({
      execute: async () => ({ unchanged: false }),
      onSuccess,
      onError,
      onAutoClose,
    });

    const changeCountBeforeDispose = onStateChange.mock.calls.length;
    controller.dispose();
    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS * 2);

    expect(onAutoClose).not.toHaveBeenCalled();
    expect(onStateChange).toHaveBeenCalledTimes(changeCountBeforeDispose);

    // Verify late response is discarded if unmounted mid-submit
    const onStateChange2 = vi.fn();
    const controller2 = createClientApplyFlowController(onStateChange2);
    const pending = createDeferred<{ unchanged: boolean }>();
    const onSuccess2 = vi.fn();
    const onAutoClose2 = vi.fn();

    const submitTask = controller2.submit({
      execute: () => pending.promise,
      onSuccess: onSuccess2,
      onError: vi.fn(),
      onAutoClose: onAutoClose2,
    });
    controller2.dispose();
    pending.resolve({ unchanged: false });
    await submitTask;
    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS * 2);

    expect(onSuccess2).not.toHaveBeenCalled();
    expect(onAutoClose2).not.toHaveBeenCalled();
  });

  it('restores idle state without closing on write error and supports clean retry', async () => {
    vi.useFakeTimers();

    const states: ClientApplyFlowState[] = [];
    const controller = createClientApplyFlowController((next) => states.push(next));
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const onAutoClose = vi.fn();

    await controller.submit({
      execute: async () => {
        throw new Error('permission denied');
      },
      onSuccess,
      onError,
      onAutoClose,
    });

    expect(controller.getState()).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
    expect(isClientApplySubmitDisabled(controller.getState().applyState)).toBe(false);
    expect(onSuccess).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS * 3);
    expect(onAutoClose).not.toHaveBeenCalled();

    // After error recovery, supports direct retry through the full success-close flow
    await controller.submit({
      execute: async () => ({ unchanged: false }),
      onSuccess,
      onError,
      onAutoClose,
    });

    expect(controller.getState().applyState).toBe('success');
    vi.advanceTimersByTime(CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS);
    expect(onAutoClose).toHaveBeenCalledTimes(1);
    expect(states.map((s) => s.applyState)).toEqual([
      'loading',
      'idle',
      'loading',
      'success',
      'idle',
    ]);
  });

  it('starts directly in unchanged phase without passing through idle when preview reports upToDate=true', async () => {
    const status = createMockClientStatus();
    const previewFn = vi.fn(
      async (): Promise<PreviewClientResult> => ({
        ok: true,
        client: 'claude-code',
        targetPath: '/mock/.claude.json',
        fileExists: true,
        zevanConfigured: true,
        upToDate: true,
        reusableOldMcps: [],
      }),
    );

    const prepared = await prepareClientApplyDialogState({
      clientId: 'claude-code',
      token: { id: 'tok_claude', name: 'Claude Code' },
      status,
      previewFn,
    });

    expect(previewFn).toHaveBeenCalledTimes(1);
    expect(prepared.initialFlowState).toEqual(UNCHANGED_CLIENT_APPLY_FLOW_STATE);
    expect(prepared.initialFlowState.applyPhase).toBe('unchanged');

    // Initializing controller with a settled frame-1 state never passes through idle
    const states: ClientApplyFlowState[] = [];
    const controller = createClientApplyFlowController(
      (next) => states.push(next),
      CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
      prepared.initialFlowState,
    );
    expect(controller.getState()).toEqual(UNCHANGED_CLIENT_APPLY_FLOW_STATE);
    expect(
      isClientApplySubmitDisabled(
        controller.getState().applyState,
        controller.getState().applyPhase,
      ),
    ).toBe(true);
    expect(states).toEqual([]);

    const execute = vi.fn(async () => ({ unchanged: false }));
    await controller.submit({
      execute,
      onSuccess: vi.fn(),
      onError: vi.fn(),
      onAutoClose: vi.fn(),
    });
    expect(execute).not.toHaveBeenCalled();
    expect(states).toEqual([]);
  });

  it('starts directly in idle phase when preview reports upToDate=false or fails', async () => {
    const status = createMockClientStatus({
      fileExists: false,
      zevanConfigured: false,
      pathStates: [
        {
          path: '/mock/.claude.json',
          fileExists: false,
          zevanConfigured: false,
          reusableOldMcps: [],
        },
      ],
    });
    const previewFn = vi.fn(
      async (): Promise<PreviewClientResult> => ({
        ok: true,
        client: 'claude-code',
        targetPath: '/mock/.claude.json',
        fileExists: false,
        zevanConfigured: false,
        upToDate: false,
        reusableOldMcps: [],
      }),
    );

    const prepared = await prepareClientApplyDialogState({
      clientId: 'claude-code',
      token: { id: 'tok_claude', name: 'Claude Code' },
      status,
      previewFn,
    });

    expect(prepared.initialFlowState).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
    expect(prepared.initialFlowState.applyPhase).toBe('idle');
    expect(
      isClientApplySubmitDisabled(
        prepared.initialFlowState.applyState,
        prepared.initialFlowState.applyPhase,
      ),
    ).toBe(false);

    // Degrades safely to writable initial state and reports error when preflight fails
    const onError = vi.fn();
    const fallback = await prepareClientApplyDialogState({
      clientId: 'claude-code',
      token: { id: 'tok_claude', name: 'Claude Code' },
      status,
      previewFn: vi.fn(async () => {
        throw new Error('disk read error');
      }),
      onError,
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(fallback.initialPreview).toBeNull();
    expect(fallback.initialFlowState).toEqual(INITIAL_CLIENT_APPLY_FLOW_STATE);
  });

  it('re-aligns preview when real disk reusableOldMcps differs from cached status', async () => {
    const status = createMockClientStatus({
      reusableOldMcps: [],
      pathStates: [
        {
          path: '/mock/.claude.json',
          fileExists: true,
          zevanConfigured: true,
          reusableOldMcps: [],
        },
      ],
    });
    const previewFn = vi
      .fn<typeof previewClientSetup>()
      .mockResolvedValueOnce({
        ok: true,
        client: 'claude-code',
        targetPath: '/mock/.claude.json',
        fileExists: true,
        zevanConfigured: true,
        upToDate: true,
        reusableOldMcps: ['github'],
      })
      .mockResolvedValueOnce({
        ok: true,
        client: 'claude-code',
        targetPath: '/mock/.claude.json',
        fileExists: true,
        zevanConfigured: true,
        upToDate: false,
        reusableOldMcps: ['github'],
      });

    const prepared = await prepareClientApplyDialogState({
      clientId: 'claude-code',
      token: { id: 'tok_claude', name: 'Claude Code' },
      status,
      previewFn,
    });

    expect(previewFn).toHaveBeenCalledTimes(2);
    expect(previewFn).toHaveBeenNthCalledWith(2, 'claude-code', {
      tokenId: 'tok_claude',
      targetPath: '/mock/.claude.json',
      archiveUpstreams: ['github'],
    });
    expect(prepared.initialCheckedArchive).toEqual({ github: true });
    expect(prepared.initialFlowState.applyPhase).toBe('idle');
  });

  it('ignores stale recheck responses when path or archive toggles trigger concurrent previews', async () => {
    const phases: string[] = [];
    const flow = createClientApplyFlowController(
      (next) => phases.push(next.applyPhase),
      CLIENT_APPLY_SUCCESS_CLOSE_DELAY_MS,
      createInitialClientApplyFlowState(true),
    );
    const recheck = createClientApplyRecheckController();

    const firstReq = createDeferred<PreviewClientResult>();
    const secondReq = createDeferred<PreviewClientResult>();
    const appliedResults: boolean[] = [];

    const firstTask = recheck.recheck(
      () => firstReq.promise,
      (res) => {
        appliedResults.push(res.upToDate);
        flow.syncUpToDate(res.upToDate);
      },
    );
    const secondTask = recheck.recheck(
      () => secondReq.promise,
      (res) => {
        appliedResults.push(res.upToDate);
        flow.syncUpToDate(res.upToDate);
      },
    );

    // Newer recheck resolves first as out-of-date and switches to writable state
    secondReq.resolve({
      ok: true,
      client: 'trae',
      targetPath: '/mock/Trae CN/User/mcp.json',
      fileExists: true,
      zevanConfigured: true,
      upToDate: false,
      reusableOldMcps: ['github'],
    });
    expect(await secondTask).toBe(true);
    expect(flow.getState().applyPhase).toBe('idle');

    // Stale earlier recheck arriving late as up-to-date must be discarded
    firstReq.resolve({
      ok: true,
      client: 'trae',
      targetPath: '/mock/Trae/User/mcp.json',
      fileExists: true,
      zevanConfigured: true,
      upToDate: true,
      reusableOldMcps: [],
    });
    expect(await firstTask).toBe(false);
    expect(appliedResults).toEqual([false]);
    expect(flow.getState().applyPhase).toBe('idle');

    // Errors from stale rechecks must not pollute the latest preflight state
    const staleErrReq = createDeferred<PreviewClientResult>();
    const freshOkReq = createDeferred<PreviewClientResult>();
    const onStaleError = vi.fn();

    const thirdTask = recheck.recheck(
      () => staleErrReq.promise,
      (res) => flow.syncUpToDate(res.upToDate),
      onStaleError,
    );
    const fourthTask = recheck.recheck(
      () => freshOkReq.promise,
      (res) => flow.syncUpToDate(res.upToDate),
    );

    freshOkReq.resolve({
      ok: true,
      client: 'trae',
      targetPath: '/mock/Trae CN/User/mcp.json',
      fileExists: true,
      zevanConfigured: true,
      upToDate: true,
      reusableOldMcps: [],
    });
    expect(await fourthTask).toBe(true);
    expect(flow.getState().applyPhase).toBe('unchanged');

    staleErrReq.reject(new Error('stale failure'));
    expect(await thirdTask).toBe(false);
    expect(onStaleError).not.toHaveBeenCalled();
    expect(flow.getState().applyPhase).toBe('unchanged');
    expect(phases).toEqual(['idle', 'unchanged']);

    // Ignore external status sync while a write is in progress
    flow.syncUpToDate(false);
    const pendingWrite = createDeferred<{ unchanged: boolean }>();
    const writeTask = flow.submit({
      execute: () => pendingWrite.promise,
      onSuccess: vi.fn(),
      onError: vi.fn(),
      onAutoClose: vi.fn(),
    });
    expect(flow.getState().applyPhase).toBe('writing');
    flow.syncUpToDate(true);
    expect(flow.getState().applyPhase).toBe('writing');

    pendingWrite.resolve({ unchanged: false });
    await writeTask;
    expect(flow.getState().applyPhase).toBe('done');
    flow.syncUpToDate(true);
    expect(flow.getState().applyPhase).toBe('done');
    flow.dispose();
    recheck.dispose();
  });
});
