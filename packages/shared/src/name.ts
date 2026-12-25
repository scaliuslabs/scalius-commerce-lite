import { z } from "zod";

/** The longest name of a record or a person, unless its own limit says otherwise. */
export const NAME_MAX_LENGTH = 100;

/** What anything may be called: one character that is not a space is a name (বই, চা, TV). */
export const nameSchema = z.string().trim().min(1).max(NAME_MAX_LENGTH);
