// No imports: `pnpm selfhost:config` reads this file with Node, so both apply one rule.

/**
 * The served store's default and largest limit per object: celld takes a request body of at most
 * 1 GiB, and one link uploads one object in one request. 1 MiB below it leaves room for nothing
 * to round up past it.
 */
export const defaultMaxBytes = 2 ** 30 - 2 ** 20;
/**
 * `TALKTO_TRANSFERS_SERVED_MAX_BYTES`: the default when unset or blank, a whole number of bytes
 * that lowers it, or null for anything else, a value above the default included.
 */
export const parseMaxBytes = (raw: string | undefined): number | null => {
  const text = raw?.trim() ?? "";
  if (text === "") return defaultMaxBytes;
  if (!/^\d{1,16}$/.test(text)) return null;
  const value = Number(text);
  return value > 0 && value <= defaultMaxBytes ? value : null;
};
