// A list an edit sends replaces the stored one whole, so an entry's limit left
// out would be a limit taken off in silence: "buy 2, get 1 free" sent back
// without `buy` is everything free. Such an edit is refused and the field
// named; null (or 0 or false where the field takes no null) takes the limit off.

export interface LeftOutLimit {
    /** The sent entry that leaves it out. */
    index: number;
    field: string;
}

type Entry = Readonly<Record<string, unknown>>;

const holds = (value: unknown) => value !== undefined && value !== null && value !== false && !(Array.isArray(value) && value.length === 0);

/**
 * The first limit a sent list leaves out that the stored one has. Entries are
 * compared within a group (`of`: an effect's target, a rate's option); an
 * entry may leave a limit out where the stored group had one without it too.
 */
export function leftOutLimit(
    stored: readonly Entry[],
    sent: readonly Entry[],
    of: (entry: Entry) => string,
    limitsOf: (entry: Entry) => readonly string[],
): LeftOutLimit | null {
    for (const [index, entry] of sent.entries()) {
        const group = of(entry);
        const before = stored.filter((candidate) => of(candidate) === group);
        for (const field of limitsOf(entry)) {
            if (entry[field] !== undefined) continue;
            const unlimited = before.filter((candidate) => !holds(candidate[field])).length;
            const silent = sent.filter((candidate) => of(candidate) === group && candidate[field] === undefined).length;
            if (before.length > unlimited && silent > unlimited) return { index, field };
        }
    }
    return null;
}

/** Why an edit that leaves a limit out is refused, in words an app or an agent can act on. */
export function leftOutLimitMessage(field: string, off = "null"): string {
    return `A list you send replaces the stored one, and the stored one has \`${field}\`: send it as you read it, or ${off} to take it off.`;
}
