/** Runs at most `limit` tasks per key at once; the others wait, first come first served. */
export class Turns {
  private readonly lines = new Map<string, { running: number; waiting: (() => void)[] }>();

  constructor(private readonly limit: number) {}

  async take<R>(key: string, task: () => Promise<R>): Promise<R> {
    const line = this.lines.get(key) ?? { running: 0, waiting: [] };
    this.lines.set(key, line);
    if (line.running < this.limit) line.running++;
    else await new Promise<void>((start) => line.waiting.push(start));
    try {
      return await task();
    } finally {
      // A waiting task takes over this one's place, so `running` does not change.
      const next = line.waiting.shift();
      if (next) next();
      else if (--line.running === 0) this.lines.delete(key);
    }
  }
}
