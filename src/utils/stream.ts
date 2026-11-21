/**
 * Async iterator and stream utilities.
 */

/**
 * Collect all values from an async iterable into an array.
 */
export async function collect<T>(
  iterable: AsyncIterable<T>,
): Promise<T[]> {
  const items: T[] = [];
  for await (const item of iterable) {
    items.push(item);
  }
  return items;
}

/**
 * Take the first N items from an async iterable.
 */
export async function* take<T>(
  iterable: AsyncIterable<T>,
  n: number,
): AsyncGenerator<T> {
  let count = 0;
  for await (const item of iterable) {
    if (count >= n) return;
    yield item;
    count++;
  }
}

/**
 * Filter an async iterable.
 */
export async function* filter<T>(
  iterable: AsyncIterable<T>,
  predicate: (item: T) => boolean,
): AsyncGenerator<T> {
  for await (const item of iterable) {
    if (predicate(item)) {
      yield item;
    }
  }
}

/**
 * Map over an async iterable.
 */
export async function* map<T, U>(
  iterable: AsyncIterable<T>,
  fn: (item: T) => U,
): AsyncGenerator<U> {
  for await (const item of iterable) {
    yield fn(item);
  }
}

/**
 * Create an async iterable from a ReadableStream.
 */
export async function* fromReadableStream<T>(
  stream: ReadableStream<T>,
): AsyncGenerator<T> {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Timeout wrapper for an async iterable.
 * Throws if no items are yielded within the timeout.
 */
export async function* withTimeout<T>(
  iterable: AsyncIterable<T>,
  timeoutMs: number,
): AsyncGenerator<T> {
  const iterator = iterable[Symbol.asyncIterator]();

  while (true) {
    const result = await Promise.race([
      iterator.next(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error(`Timeout after ${timeoutMs}ms`)),
          timeoutMs,
        ),
      ),
    ]);

    if (result.done) return;
    yield result.value;
  }
}
