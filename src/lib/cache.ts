type Entry = { value: Promise<unknown>; expires: number };

/**
 * How long shop data may stay in memory. On Vercel several copies of the API run, and only one of them
 * hears of a change, so there every request reads the database.
 */
export const shopSeconds = process.env.VERCEL ? 0 : 60;

/** Small memory cache. Requests that ask for the same thing at once share one load. */
export class Cache {
  private entries = new Map<string, Entry>();
  constructor(
    private seconds: number,
    private limit = 500,
    /** Answer with the old value at once while a new one is loaded. clear() still takes effect immediately. */
    private serveStale = false,
  ) {}

  get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const found = this.entries.get(key);
    if (found && found.expires > Date.now()) return found.value as Promise<T>;
    if (found && this.serveStale && this.seconds) {
      found.expires = Date.now() + this.seconds * 1000;
      load().then(
        (value) => {
          // Not if the entry was cleared meanwhile: the new value could already be old.
          if (this.entries.get(key) === found) found.value = Promise.resolve(value);
        },
        () => {},
      );
      return found.value as Promise<T>;
    }
    this.entries.delete(key);
    if (this.entries.size >= this.limit) this.entries.delete(this.entries.keys().next().value!);
    const value = load();
    const entry = { value, expires: Date.now() + this.seconds * 1000 };
    this.entries.set(key, entry);
    value.catch(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
    });
    return value;
  }

  delete(key: string) {
    this.entries.delete(key);
  }
  clear() {
    this.entries.clear();
  }
}
