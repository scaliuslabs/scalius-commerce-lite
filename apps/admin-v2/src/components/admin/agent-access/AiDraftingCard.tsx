/**
 * Settings → Integrations → Drafting with AI: the AI providers of installed
 * apps, which add "Draft with AI" to the theme editor (none is built in, and
 * Scalius holds no model key). Without one, the card says how to get one.
 */
import { AppServices } from "~/components/admin/settings/AppKindCard";
import { SettingsCard } from "~/components/admin/settings/SettingsPage";
import { useMessages } from "~/i18n";
import { aiAccessMessages } from "~/i18n/settings-ai-access";

export function AiDraftingCard() {
  const t = useMessages(aiAccessMessages);
  return (
    <SettingsCard id="aiDrafting" title={t("draftingTitle")} description={t("draftingDescription")}>
      <AppServices kind="ai" empty={t("draftingEmpty")} />
    </SettingsCard>
  );
}
