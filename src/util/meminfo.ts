/** Parses Linux `/proc/meminfo` kB lines into a map from field name to KiB value. */
export function parseMeminfoKiB(text: string): ReadonlyMap<string, number> {
  const kib = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = /^(\w+):\s+(\d+)\s+kB$/.exec(line.trim());
    if (match !== null) kib.set(match[1]!, Number(match[2]));
  }
  return kib;
}
