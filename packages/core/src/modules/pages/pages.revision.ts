import { pages } from "@scalius/database/schema";
import { recordRevisions } from "../../utils/record-revisions";
import { PAGE_BATCH_LIMIT } from "./pages.validation";

export const pageRevisions = recordRevisions({ table: pages, noun: "page", plural: "pages", limit: PAGE_BATCH_LIMIT });
