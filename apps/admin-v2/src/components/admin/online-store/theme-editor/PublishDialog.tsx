/**
 * Publishing, WordPress's save summary (research §3.8): what goes live,
 * grouped as the pages it touches and the store-wide settings (marked as
 * site-wide), a warning for AI-drafted sections no one has opened yet, and
 * the sections still holding sample words (left out for buyers), and a note
 * for the version history. This one dialog is also the review point
 * for AI drafts: it warns, it never forces a tick. Parts of apps that are off
 * or no longer have them are listed too: shoppers see nothing there.
 */
import { useEffect, useRef, useState } from "react";
import { Sparkles, TriangleAlert } from "lucide-react";
import { compareThemeDocuments, storefrontSectionsWithSamples, type StorefrontSection, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { useMessages } from "~/i18n";
import { themeEditorFull } from "~/i18n/theme-editor-panes";
import { useChangeText } from "./ThemeHistory";
import { Field } from "~/components/ui/field";
import { ThemePartsNotShownAlert } from "~/components/admin/apps/ThemeAppParts";
import type { ThemePartsNotShown } from "~/components/admin/apps/theme-app-parts";

export function PublishDialog({ open, onOpenChange, live, draft, held, keptHere = false, unopenedAi, sectionName, publishing, notShown = [], settingsMissing = null, onOpenSection, onShowProblem, onPublish }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  live: StorefrontThemeDocument;
  /** What goes live: the editor's saved (or about to be saved) document. */
  draft: StorefrontThemeDocument;
  /** Settings to fix: their edits cannot be saved, so they would not go live. */
  held: number;
  /** Edits waiting on those settings are kept in this browser (none when only the saved draft fails them). */
  keptHere?: boolean;
  unopenedAi: readonly StorefrontSection[];
  sectionName: (section: StorefrontSection) => string;
  publishing: boolean;
  /** The draft's app parts the store does not show. */
  notShown?: readonly ThemePartsNotShown[];
  /** App parts a refused publish named as missing a required setting: a section links to its settings. */
  settingsMissing?: ReadonlyArray<{ path: string; section: StorefrontSection | null }> | null;
  onOpenSection: (id: string) => void;
  /** Closes the dialog and puts the cursor in the first setting to fix. */
  onShowProblem: () => void;
  onPublish: (note: string) => void;
}) {
  const t = useMessages(themeEditorFull);
  const [note, setNote] = useState("");
  const publish = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) setNote("");
  }, [open]);
  // While it publishes the live theme becomes the draft: what is on its way stays listed, never "No changes."
  const compared = open ? compareThemeDocuments(live, draft) : [];
  const asked = useRef(compared);
  if (!publishing) asked.current = compared;
  const changes = publishing ? asked.current : compared;
  const samples = open ? storefrontSectionsWithSamples(draft) : [];
  const text = useChangeText([draft, live], sectionName);
  const pages = changes.filter((change) => change.kind !== "settings-changed");
  const settings = changes.filter((change) => change.kind === "settings-changed");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="sm:max-w-lg"
        data-publish-dialog
        // He pressed Publish to publish: the keyboard starts there, not in the note.
        onOpenAutoFocus={(event) => {
          if (!publish.current || publish.current.disabled) return;
          event.preventDefault();
          publish.current.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>{t("publishTitle")}</DialogTitle>
          <DialogDescription>{t("publishHelp")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <ThemePartsNotShownAlert groups={notShown} />
          {settingsMissing ? (
            <Alert variant="destructive" data-publish-settings-missing>
              <TriangleAlert aria-hidden="true" />
              <AlertDescription>
                <p>{t("publishSettingsMissing", { count: Math.max(1, settingsMissing.length) })}</p>
                <ul className="mt-1 space-y-0.5">
                  {settingsMissing.map(({ path, section }) => (
                    <li key={path}>
                      {section
                        ? <Button type="button" variant="link" size="sm" onClick={() => onOpenSection(section.id)}>{t("publishFixPart", { name: sectionName(section) })}</Button>
                        : t("publishSettingsMissingTheme")}
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          {unopenedAi.length > 0 ? (
            <Alert variant="warning">
              <Sparkles aria-hidden="true" />
              <AlertDescription>
                <p>{unopenedAi.length === 1 ? t("publishAiWarningOne") : t("publishAiWarning", { count: unopenedAi.length })}</p>
                <ul className="mt-1 space-y-0.5">
                  {unopenedAi.map((section) => (
                    <li key={section.id}>
                      <Button type="button" variant="link" size="sm" onClick={() => onOpenSection(section.id)}>{sectionName(section)}</Button>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          {samples.length > 0 ? (
            <Alert variant="warning" data-publish-samples>
              <TriangleAlert aria-hidden="true" />
              <AlertDescription>
                <p>{t("publishSamples")}</p>
                <ul className="mt-1 space-y-0.5">
                  {samples.map((section) => (
                    <li key={section.id}>
                      <Button type="button" variant="link" size="sm" onClick={() => onOpenSection(section.id)}>{sectionName(section)}</Button>
                    </li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          ) : null}
          {held > 0 ? (
            <Alert variant="warning" data-publish-held>
              <TriangleAlert aria-hidden="true" />
              <AlertDescription>
                <p>{t(keptHere ? "publishHeld" : "publishHeldSaved", { count: held })}</p>
                <span className="mt-2 flex"><Button type="button" variant="outline" size="sm" onClick={onShowProblem}>{t("publishFix")}</Button></span>
              </AlertDescription>
            </Alert>
          ) : changes.length === 0 ? <p className="text-body text-muted-foreground">{t("noChanges")}</p> : null}
          {pages.length > 0 ? (
            <section className="space-y-1">
              <h3 className="text-heading-sm">{t("publishPages")}</h3>
              <ul className="list-disc space-y-1 ps-5 text-body">
                {pages.map((change, index) => <li key={index}>{text(change)}</li>)}
              </ul>
            </section>
          ) : null}
          {settings.length > 0 ? (
            <section className="space-y-1">
              <h3 className="flex items-center gap-1.5 text-heading-sm">
                <TriangleAlert className="size-4 text-warning" aria-hidden="true" />
                {t("publishSiteWide")}
              </h3>
              <p className="text-body text-muted-foreground">{t("publishSiteWideHelp")}</p>
              <ul className="list-disc space-y-1 ps-5 text-body">
                {settings.map((change, index) => <li key={index}>{text(change)}</li>)}
              </ul>
            </section>
          ) : null}
          <Field id="theme-publish-note" label={t("publishNote")} help={t("publishNoteHelp")}>
            <Input id="theme-publish-note" maxLength={500} value={note} onChange={(event) => setNote(event.target.value)} />
          </Field>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
          {/* A held edit would not go live: publishing waits until it is fixed. */}
          <Button ref={publish} type="button" loading={publishing} disabled={changes.length === 0 || held > 0} onClick={() => onPublish(note.trim())}>{t("publish")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
