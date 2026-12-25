import { categories } from "@scalius/database/schema";
import { recordRevisions } from "../../utils/record-revisions";
import { CATEGORY_BATCH_LIMIT } from "./categories.validation";

export const categoryRevisions = recordRevisions({ table: categories, noun: "category", plural: "categories", limit: CATEGORY_BATCH_LIMIT });
