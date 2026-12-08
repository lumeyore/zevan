/** Create a queue function that runs asynchronous write tasks serially in order */
export function createSerialWriteQueue<TState>(getLatest: () => TState | null) {
  let chain: Promise<void> = Promise.resolve();

  return async <TResult>(
    task: (latest: TState) => Promise<TResult>,
  ): Promise<TResult | undefined> => {
    let result: TResult | undefined;
    let capturedError: unknown;
    let hasError = false;
    const run = async () => {
      const latest = getLatest();
      if (!latest) return;
      try {
        result = await task(latest);
      } catch (err: unknown) {
        capturedError = err;
        hasError = true;
      }
    };
    const next = chain.then(run, run);
    chain = next;
    await next;
    if (hasError) {
      throw capturedError;
    }
    return result;
  };
}
