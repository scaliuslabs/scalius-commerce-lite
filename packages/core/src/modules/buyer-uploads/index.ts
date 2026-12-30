// Files a person hands to an app, kept privately in R2 through one pipeline
// (store.ts): a buyer's answers to `file` inputs at checkout, bound to the order
// that uses them; staff's files for an app's admin forms; and what a proven person
// gives an app's own page. A leaf domain: it imports no other domain. The
// order commit's binding lives with the orders domain (orders/buyer-upload-claims.ts)
// and erasure's deletes with customer erasure.
export { deleteUploads, newBuyerUploadId } from "./store";
export {
    buyerUploadDueProbes,
    listOrderBuyerUploads,
    readAttachedBuyerUpload,
    removeStagedBuyerUpload,
    stageBuyerUpload,
    sweepBuyerUploads,
    type OrderBuyerUpload,
    type StageBuyerUploadInput,
    type StagedBuyerUpload,
} from "./uploads";
export { appUploadStaffKey, buyerUploadVisitorKey, pageUploadPersonKey, signBuyerUploadLink, verifyBuyerUploadLink } from "./links";
export { stageAppUpload, type StagedAppUpload } from "./app-uploads";
export { dropPageUploads, storePageUploads, type GivenFile, type PageFilePerson } from "./page-uploads";
