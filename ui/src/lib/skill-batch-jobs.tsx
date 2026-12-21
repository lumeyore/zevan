import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getErrorMessage } from '@/lib/format';
import { clearPageCache } from '@/lib/page-cache';

export const SSE_TRAILING_SUPPRESS_MS = 500;
const MAX_RETAINED_FINISHED_JOBS = 6;

let activeBatchDepth = 0;
let sseSuppressUntilMs = 0;

/** Returns whether background skill batch execution is active or in its trailing SSE echo window */
export function isSkillBatchSuppressingSse(): boolean {
  return activeBatchDepth > 0 || Date.now() < sseSuppressUntilMs;
}

/** Distinguishes a running queue from its trailing event window. */
export function isSkillBatchRunning() {
  return activeBatchDepth > 0;
}

export type SkillBatchJobKind =
  | 'adopt'
  | 'migrate'
  | 'remove'
  | 'enable'
  | 'disable'
  | 'update'
  | 'install'
  | 'uninstall'
  | 'delete';

export type SkillBatchJobStatus = 'queued' | 'running' | 'done' | 'cancelled';

export interface SkillBatchJobLogEntry {
  id: string;
  name: string;
  status: 'ok' | 'skipped' | 'failed';
  message: string;
}

export interface SkillBatchJob {
  id: string;
  kind: SkillBatchJobKind;
  groupKey?: string;
  title: string;
  targetLabel?: string;
  total: number;
  done: number;
  succeeded: number;
  skipped: number;
  failed: number;
  currentName: string;
  status: SkillBatchJobStatus;
  logs: SkillBatchJobLogEntry[];
}

export interface SkillBatchItemOutcome {
  status: 'ok' | 'skipped' | 'failed';
  message?: string;
  addedCount?: number;
}

export interface EnqueueSkillBatchJobOptions<T> {
  kind: SkillBatchJobKind;
  title: string;
  groupKey?: string;
  targetLabel?: string;
  items: readonly T[];
  getItemName: (item: T) => string;
  runItem: (item: T) => Promise<SkillBatchItemOutcome>;
  bumpSkillCountOnOk?: boolean | number;
  onSettled?: (job: SkillBatchJob, outcomes: SkillBatchItemOutcome[]) => void;
}

interface InternalQueuedTask<T = unknown> {
  job: SkillBatchJob;
  cancelled?: boolean;
  options: EnqueueSkillBatchJobOptions<T>;
}

export interface SkillBatchJobContextValue {
  jobs: readonly SkillBatchJob[];
  activeJob: SkillBatchJob | null;
  visibleJob: SkillBatchJob | null;
  queuedCount: number;
  completedTick: number;
  enqueueSkillBatchJob: <T>(options: EnqueueSkillBatchJobOptions<T>) => string;
  cancelJob: (jobId: string) => void;
  dismissJob: (jobId: string) => void;
  getActiveGroupJob: (groupKey: string) => SkillBatchJob | null;
}

const SkillBatchJobContext = createContext<SkillBatchJobContextValue | null>(null);

export interface SkillBatchJobProviderProps {
  children: ReactNode;
  onSkillCountDelta?: (delta: number) => void;
  onBatchSettled?: () => void;
}

let nextBatchJobSeq = 0;

function trimRetainedJobs(jobs: SkillBatchJob[]): SkillBatchJob[] {
  let remaining = MAX_RETAINED_FINISHED_JOBS;
  return jobs
    .slice()
    .reverse()
    .filter((job) => job.status === 'queued' || job.status === 'running' || remaining-- > 0)
    .reverse();
}

/** Provides an App-level FIFO sequential queue for multi-skill background operations */
export function SkillBatchJobProvider({
  children,
  onSkillCountDelta,
  onBatchSettled,
}: SkillBatchJobProviderProps) {
  const [jobs, setJobs] = useState<SkillBatchJob[]>([]);
  const [completedTick, setCompletedTick] = useState(0);

  const mountedRef = useRef(true);
  const queueRef = useRef<InternalQueuedTask[]>([]);
  const workerRunningRef = useRef(false);
  const runningRef = useRef<InternalQueuedTask | null>(null);
  const onCountDeltaRef = useRef(onSkillCountDelta);
  onCountDeltaRef.current = onSkillCountDelta;
  const onSettledRef = useRef(onBatchSettled);
  onSettledRef.current = onBatchSettled;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      activeBatchDepth = 0;
      sseSuppressUntilMs = 0;
      runningRef.current = null;
      queueRef.current = [];
    };
  }, []);

  const updateJob = useCallback((next: SkillBatchJob) => {
    if (!mountedRef.current) return;
    setJobs((prev) =>
      next.status === 'running'
        ? prev.map((job) => (job.id === next.id ? next : job))
        : trimRetainedJobs([...prev.filter((job) => job.id !== next.id), next]),
    );
  }, []);

  const drainQueue = useCallback(async () => {
    if (workerRunningRef.current) return;
    workerRunningRef.current = true;

    try {
      while (mountedRef.current && queueRef.current.length > 0) {
        const task = queueRef.current.shift();
        if (!task) continue;
        const { job, options } = task;
        runningRef.current = task;
        const outcomes: SkillBatchItemOutcome[] = [];
        const progress = { ...job, logs: [] as SkillBatchJobLogEntry[] };
        for (const item of options.items) {
          if (!mountedRef.current || task.cancelled) break;
          const itemName = options.getItemName(item);
          const length = progress.done;
          updateJob({
            ...progress,
            status: 'running',
            currentName: itemName,
            get logs() {
              return progress.logs.slice(0, length);
            },
          });
          let outcome: SkillBatchItemOutcome;
          try {
            outcome = await options.runItem(item);
          } catch (err: unknown) {
            outcome = {
              status: 'failed',
              message: getErrorMessage(err),
            };
          }
          outcomes.push(outcome);
          progress.done += 1;

          if (outcome.status === 'ok') {
            progress.succeeded += 1;
            const delta = outcome.addedCount ?? Number(options.bumpSkillCountOnOk ?? 0);
            if (delta !== 0) {
              onCountDeltaRef.current?.(delta);
            }
          } else if (outcome.status === 'skipped') {
            progress.skipped += 1;
          } else {
            progress.failed += 1;
          }

          progress.logs.push({
            id: `${job.id}-${progress.done}`,
            name: itemName,
            status: outcome.status,
            message: outcome.message ?? '',
          });
        }
        if (!mountedRef.current) break;
        const settledSnapshot: SkillBatchJob = {
          ...progress,
          currentName: '',
          status: task.cancelled ? 'cancelled' : 'done',
        };
        runningRef.current = null;
        sseSuppressUntilMs = Date.now() + SSE_TRAILING_SUPPRESS_MS;
        activeBatchDepth = Math.max(0, activeBatchDepth - 1);
        clearPageCache('skills:');
        updateJob(settledSnapshot);
        onSettledRef.current?.();
        setCompletedTick((tick) => tick + 1);
        options.onSettled?.(settledSnapshot, outcomes);
      }
    } finally {
      workerRunningRef.current = false;
      if (mountedRef.current && queueRef.current.length > 0) {
        void drainQueue();
      }
    }
  }, [updateJob]);

  const enqueueSkillBatchJob = useCallback(
    <T,>(options: EnqueueSkillBatchJobOptions<T>): string => {
      const id = `skill-batch-${++nextBatchJobSeq}`;
      const newJob: SkillBatchJob = {
        id,
        kind: options.kind,
        groupKey: options.groupKey,
        title: options.title,
        targetLabel: options.targetLabel,
        total: options.items.length,
        done: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        currentName: options.items.length > 0 ? options.getItemName(options.items[0]) : '',
        status: 'queued',
        logs: [],
      };

      activeBatchDepth += 1;
      setJobs((prev) => trimRetainedJobs([...prev, newJob]));
      queueRef.current.push({
        job: newJob,
        options: options as EnqueueSkillBatchJobOptions<unknown>,
      });
      void drainQueue();
      return id;
    },
    [drainQueue],
  );

  const cancelJob = useCallback(
    (id: string) => {
      const running = runningRef.current;
      if (running?.job.id === id) {
        running.cancelled = true;
        return;
      }
      const index = queueRef.current.findIndex((task) => task.job.id === id);
      if (index < 0) return;
      const [{ job }] = queueRef.current.splice(index, 1);
      activeBatchDepth = Math.max(0, activeBatchDepth - 1);
      updateJob({ ...job, status: 'cancelled', currentName: '' });
    },
    [updateJob],
  );

  const dismissJob = useCallback((jobId: string) => {
    setJobs((prev) => {
      const targetIndex = prev.findIndex((job) => job.id === jobId);
      if (targetIndex < 0) return prev;
      return prev.filter(
        (job, index) => job.status === 'running' || job.status === 'queued' || index > targetIndex,
      );
    });
  }, []);

  const activeJob = useMemo(
    () =>
      jobs.find((job) => job.status === 'running') ??
      jobs.find((j) => j.status === 'queued') ??
      null,
    [jobs],
  );

  const visibleJob = activeJob ?? jobs.at(-1) ?? null;

  const queuedCount = useMemo(() => jobs.filter((job) => job.status === 'queued').length, [jobs]);

  const getActiveGroupJob = useCallback(
    (groupKey: string): SkillBatchJob | null => {
      if (!groupKey) return null;
      return (
        jobs.find(
          (job) =>
            job.groupKey === groupKey && (job.status === 'running' || job.status === 'queued'),
        ) ?? null
      );
    },
    [jobs],
  );

  const value = useMemo<SkillBatchJobContextValue>(
    () => ({
      jobs,
      activeJob,
      visibleJob,
      queuedCount,
      completedTick,
      enqueueSkillBatchJob,
      cancelJob,
      dismissJob,
      getActiveGroupJob,
    }),
    [
      activeJob,
      cancelJob,
      completedTick,
      dismissJob,
      enqueueSkillBatchJob,
      getActiveGroupJob,
      jobs,
      queuedCount,
      visibleJob,
    ],
  );

  return <SkillBatchJobContext.Provider value={value}>{children}</SkillBatchJobContext.Provider>;
}

/** Reads the global skill batch job runner when mounted under SkillBatchJobProvider */
export function useOptionalSkillBatchJobs(): SkillBatchJobContextValue | null {
  return useContext(SkillBatchJobContext);
}

/** Reads the global skill batch job runner, throwing if outside SkillBatchJobProvider */
export function useSkillBatchJobs(): SkillBatchJobContextValue {
  const ctx = useContext(SkillBatchJobContext);
  if (!ctx) {
    throw new Error('useSkillBatchJobs must be used inside SkillBatchJobProvider');
  }
  return ctx;
}
