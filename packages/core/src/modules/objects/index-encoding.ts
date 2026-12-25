// The rules of a record write and of a query over one (@scalius/shared/plugins/app-storage), refusing
// as an `ObjectError`.
import { objectStorageRules } from "@scalius/shared/plugins/app-storage";
import { ObjectError } from "./errors";

export { indexPrefixUpperBound, type IndexScalar } from "@scalius/shared/plugins/app-storage";

export const {
  requireRecordId, requireRecord, encodeIndexTuple, recordIndexColumns, recordTotals, storedWhere, planQuery, planList, planTotals, addTotals, encodeCursor, decodeCursor,
} = objectStorageRules((code, message) => {
  throw new ObjectError(code, message);
});
