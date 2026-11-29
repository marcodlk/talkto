/*
  What a server object keeps in memory between requests (service.ts `Memory`), bounded by the
  bytes it holds rather than by how many entries: one page or document can be megabytes. Setting
  an entry past the budget drops the least recently used ones first; an entry larger than the whole
  budget is not kept. Losing one is safe: a page text is read again, a document asked for again.
*/

export interface Bounded<V> {
  readonly get: (key: string) => V | undefined;
  readonly set: (key: string, value: V) => void;
  readonly delete: (key: string) => void;
  /** Every entry, least recently used first. */
  readonly entries: () => IterableIterator<[string, V]>;
  /** The bytes held, as `sizeOf` counts them. */
  readonly bytes: () => number;
}

/** A string's size in memory: two bytes per UTF-16 code unit. */
export const stringBytes = (text: string) => text.length * 2;

export const bounded = <V>(budget: number, sizeOf: (value: V) => number): Bounded<V> => {
  const items = new Map<string, { readonly value: V; readonly size: number }>();
  let held = 0;
  const remove = (key: string) => {
    const item = items.get(key);
    if (item === undefined) return;
    items.delete(key);
    held -= item.size;
  };
  return {
    get: (key) => {
      const item = items.get(key);
      if (item === undefined) return undefined;
      // Map keeps insertion order: setting it again makes it the most recent.
      items.delete(key);
      items.set(key, item);
      return item.value;
    },
    set: (key, value) => {
      remove(key);
      const size = sizeOf(value);
      if (size > budget) return;
      for (const [oldest] of items) {
        if (held + size <= budget) break;
        remove(oldest);
      }
      items.set(key, { value, size });
      held += size;
    },
    delete: remove,
    entries: function* () {
      for (const [key, item] of items) yield [key, item.value];
    },
    bytes: () => held,
  };
};
