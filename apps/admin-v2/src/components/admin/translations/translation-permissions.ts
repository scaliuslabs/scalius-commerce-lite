// Who may translate what (docs/MARKETS-DESIGN.md D9): the translation
// permissions, or each resource type's own view and edit permissions, the
// table the API checks (core rbac/translation-permissions.ts).
import { mayTranslate } from "@scalius/core/auth/rbac/translation-permissions";
import type { TranslationEditorType } from "~/lib/translation-types";

export { readableTranslationTypes } from "@scalius/core/auth/rbac/translation-permissions";

export function canEditTranslations(hasPermission: (permission: string) => boolean, type: TranslationEditorType): boolean {
  return mayTranslate(hasPermission, type, "edit");
}
