/**
 * A covering array: rows, each one choice per factor, so that every pair of
 * levels that can stand together is in one row. Greedy, so the first rows
 * cover the most: a quick run takes a prefix. The same seed gives the same
 * rows. The settings (combinations.ts) and the goods (goods.ts) are both made
 * with it.
 */
export type CombinationRow = Record<string, string>;

/** One choice: its levels, and where each can stand. A factor named like a key of the place is the place's own value. */
export interface Factor<Place> {
  name: string;
  levels: string[];
  shows: (place: Place, level: string) => boolean;
}

/** A small seeded generator (mulberry32). */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CombinationSet {
  rows: CombinationRow[];
  /** Pairs of levels that can stand on one screen. */
  pairs: number;
  /** After each row, how many of them are covered. */
  covered: number[];
}

/** `places`: every combination of what decides which factors stand on the row; `first`: rows that lead whatever they cover. */
export function coveringArray<Place extends object>({ factors, places, first = [], seed }: { factors: Array<Factor<Place>>; places: Place[]; first?: CombinationRow[]; seed: number }): CombinationSet {
  const random = generator(seed);
  /** The place's own value of a factor, or undefined for a factor that only stands on it. */
  const own = (place: Place, name: string) => (place as Record<string, unknown>)[name];
  // Every level of every factor is one number; `where` holds the places it can stand in, as bits.
  const levels = factors.flatMap((factor, f) => factor.levels.map((level) => ({ f, name: factor.name, level })));
  const from = factors.map((_, f) => levels.findIndex((each) => each.f === f));
  const where = levels.map(({ f, name, level }) => places.reduce((bits, place, index) =>
    ((own(place, name) === undefined ? factors[f]!.shows(place, level) : String(own(place, name)) === level) ? bits | (1n << BigInt(index)) : bits), 0n));
  const size = levels.length;
  const open = new Uint8Array(size * size);
  let pairs = 0;
  for (let a = 0; a < size; a += 1) for (let b = a + 1; b < size; b += 1) {
    if (levels[a]!.f !== levels[b]!.f && (where[a]! & where[b]!) !== 0n) { open[a * size + b] = 1; pairs += 1; }
  }
  const isOpen = (a: number, b: number) => (a < b ? open[a * size + b]! : open[b * size + a]!) === 1;
  let left = pairs;
  const covered: number[] = [];
  const rows: CombinationRow[] = [];

  /** Fills a row from the levels it must hold, one factor at a time, each with the level that closes the most open pairs. */
  const fill = (place: Place, held: number[]): { row: number[]; gain: number } => {
    const row = new Array<number>(factors.length).fill(-1);
    for (const level of held) row[levels[level]!.f] = level;
    const chosen = held.slice();
    const order = factors.map((_, f) => f).filter((f) => row[f] === -1);
    for (let index = order.length - 1; index > 0; index -= 1) {
      const other = Math.floor(random() * (index + 1));
      [order[index], order[other]] = [order[other]!, order[index]!];
    }
    const bit = 1n << BigInt(places.indexOf(place));
    let gain = 0;
    for (let a = 0; a < chosen.length; a += 1) for (let b = a + 1; b < chosen.length; b += 1) gain += isOpen(chosen[a]!, chosen[b]!) ? 1 : 0;
    for (const f of order) {
      let best = -1;
      let bestGain = -1;
      const start = from[f]!;
      const count = factors[f]!.levels.length;
      const turn = Math.floor(random() * count);
      for (let step = 0; step < count; step += 1) {
        const level = start + ((step + turn) % count);
        if ((where[level]! & bit) === 0n) continue;
        let closes = 0;
        for (const other of chosen) closes += isOpen(level, other) ? 1 : 0;
        if (closes > bestGain) { best = level; bestGain = closes; }
      }
      if (best < 0) continue;
      row[f] = best;
      chosen.push(best);
      gain += bestGain;
    }
    return { row, gain };
  };
  const levelOf = (name: string, level: string) => {
    const at = levels.findIndex((each) => each.name === name && each.level === level);
    if (at < 0) throw new Error(`No level ${name}=${level} in the combinations.`);
    return at;
  };
  const placeLevels = (place: Place) => Object.entries(place).map(([name, value]) => levelOf(name, String(value)));
  const take = (row: number[]) => {
    const chosen = row.filter((level) => level >= 0);
    for (let a = 0; a < chosen.length; a += 1) for (let b = a + 1; b < chosen.length; b += 1) {
      const [low, high] = chosen[a]! < chosen[b]! ? [chosen[a]!, chosen[b]!] : [chosen[b]!, chosen[a]!];
      if (open[low * size + high]) { open[low * size + high] = 0; left -= 1; }
    }
    rows.push(Object.fromEntries(chosen.map((level) => [levels[level]!.name, levels[level]!.level])));
    covered.push(pairs - left);
  };

  for (const row of first) {
    const place = places.find((each) => Object.entries(each).every(([name, value]) => row[name] === String(value)));
    if (!place) throw new Error(`No place for the first row ${Object.entries(row).map(([name, level]) => `${name}=${level}`).join(", ")}.`);
    take(fill(place, Object.entries(row).map(([name, level]) => levelOf(name, level))).row);
  }
  let cursor = 0;
  while (left > 0) {
    let best: { row: number[]; gain: number } | null = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      // An open pair, then a place both its levels stand in.
      cursor = (cursor + Math.floor(random() * open.length)) % open.length;
      while (open[cursor] === 0) cursor = (cursor + 1) % open.length;
      const [a, b] = [Math.floor(cursor / size), cursor % size];
      const both = where[a]! & where[b]!;
      const fits = places.filter((_, index) => (both >> BigInt(index)) & 1n);
      const place = fits[Math.floor(random() * fits.length)]!;
      const candidate = fill(place, [...new Set([...placeLevels(place), a, b])]);
      if (!best || candidate.gain > best.gain) best = candidate;
    }
    take(best!.row);
  }
  return { rows, pairs, covered };
}
