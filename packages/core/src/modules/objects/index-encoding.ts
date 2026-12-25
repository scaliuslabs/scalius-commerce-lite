// The rules of a record write (@scalius/shared/plugins/app-storage), refusing
// as an `ObjectError`, and the range of the index encoding they write.
import { objectStorageRules } from "@scalius/shared/plugins/app-storage";
import { ObjectError } from "./errors";

export type { IndexScalar } from "@scalius/shared/plugins/app-storage";

export const { requireRecordId, requireRecord, requireNoRange, indexScalar, indexedValue, encodeIndexTuple, recordIndexColumns } = objectStorageRules((code, message) => {
  throw new ObjectError(code, message);
});

/**
 * The exclusive upper bound of every encoding that starts with `prefixHex`:
 * hex digits all sort below `g` in every collation.
 */
export function indexPrefixUpperBound(prefixHex: string): string {
  return `${prefixHex}g`;
}
