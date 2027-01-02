/** Runs at most `limit` tasks at once; the others wait, first come first served. */
export class Turns {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async take<R>(task: () => Promise<R>): Promise<R> {
    if (this.running < this.limit) this.running++;
    else await new Promise<void>((start) => this.waiting.push(start));
    try {
      return await task();
    } finally {
      // A waiting task takes over this one's place, so `running` does not change.
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}
