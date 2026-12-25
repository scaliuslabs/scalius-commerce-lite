import { useCallback, useState } from "react";
import { presenceKey } from "~/lib/realtime/store";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { FormField } from "../ui/form";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Checkbox } from "../ui/checkbox";
import { SearchableSelect } from "../ui/searchable-select";
import { FormContainer } from "@/components/admin/shared/FormContainer";
import { RecordField, RecordImageCard, RichTextRecordField, ViewOnStoreButton } from "@/components/admin/shared/record-fields";
import { RecordSearchListing } from "@/components/admin/search-listing/RecordSearchListing";
import { SaveConflict, SaveNotCompleted } from "@/components/admin/shared/SaveBar";
import { copyValues, rebaseForm } from "@/components/admin/shared/use-form-save-bar";
import { pageQueryOptions, type PageDto } from "@/lib/api-query-options/pages";
import { toPageFormValues } from "@/lib/page-form-values";
import { useAutoHandle } from "~/lib/handle-spelling";
import { postApiV1AdminPages, putApiV1AdminPagesById } from "@scalius/api-client/sdk";
import { apiData } from "@/lib/api";
import { AdminApiResponseError } from "@/lib/admin-api-error";
import { pageFormSchema, type PageFormInput, type PageFormValues } from "@/lib/form-schemas";
import { useEntityFormSubmit } from "@/hooks/use-entity-form-submit";
import { queryKeys } from "@/lib/query-keys";
import { usePermissions } from "@/contexts/PermissionContext";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { formatDateTime, getLocale, useMessages } from "~/i18n";
import { formatList } from "@scalius/shared/locale-words";
import { pageFormMessages } from "~/i18n/page-form";
import { defaultPageScheduleDate, toDateTimeLocalValue, type PagePublicationMode } from "@/lib/page-publication";
import { pageIsShadowedByStoreRoute } from "./pages/page-list-state";
import { toCreatePageInput, toUpdatePageInput } from "@/lib/page-form-input";
import { LazyCustomFieldsCard } from "./custom-fields/LazyCustomFieldsCard";
import { AppActionsMenu } from "./apps/ui/AppActionsMenu";
import { AppResourceCards } from "./apps/ui/AppResourceCards";
import { ChoiceField, ReadOnlyValue } from "~/components/ui/field";
import { richTextOrEmpty } from "~/lib/rich-text-value";

interface PageFormProps {
  defaultValues?: Partial<PageFormValues>;
  isEdit?: boolean;
  /** Where the back arrow goes instead of the list (a page opened from Settings → Policies). */
  backUrl?: string;
  contentType?: "page" | "article";
}

function ArticleTagsInput({ value, onChange }: { value: string[]; onChange: (value: string[]) => void }) {
  const t = useMessages(pageFormMessages);
  const [draft, setDraft] = useState(() => value.join(", "));

  return (
    <Input
      placeholder={t("tagsPlaceholder")}
      value={draft}
      onChange={(event) => {
        const nextDraft = event.target.value;
        setDraft(nextDraft);
        const seen = new Set<string>();
        onChange(
          nextDraft
            .split(",")
            .map((tag) => tag.trim())
            .filter((tag) => {
              const normalized = tag.toLocaleLowerCase("en-US");
              if (!tag || seen.has(normalized)) return false;
              seen.add(normalized);
              return true;
            }),
        );
      }}
    />
  );
}

export function PageForm({ defaultValues, isEdit = false, contentType = "page", backUrl }: PageFormProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const t = useMessages(pageFormMessages);
  const { hasPermission } = usePermissions();
  const canCreate = hasPermission(PERMISSIONS.PAGES_CREATE);
  const canPublish = hasPermission(PERMISSIONS.PAGES_PUBLISH);
  const canSave = isEdit ? hasPermission(PERMISSIONS.PAGES_EDIT) : canCreate;
  const isArticle = contentType === "article";
  const pathFor = (slug: string) => (isArticle ? `/blog/${slug}` : `/${slug}`);

  const form = useForm<PageFormInput, unknown, PageFormValues>({
    resolver: zodResolver(pageFormSchema),
    defaultValues: {
      contentType,
      title: "",
      slug: "",
      excerpt: null,
      author: null,
      tags: [],
      metaTitle: null,
      metaDescription: null,
      canonicalPath: null,
      noIndex: false,
      excludeFromSitemap: false,
      publicationMode: "draft",
      publishedAt: null,
      hideHeader: false,
      hideFooter: false,
      hideTitle: false,
      featuredImage: null,
      ...defaultValues,
      savedSlug: defaultValues?.id ? defaultValues.slug : undefined,
      content: richTextOrEmpty(defaultValues?.content),
    },
  });

  const { isSubmitting, handleSubmit: submitEntity } = useEntityFormSubmit<PageFormValues>({
    isEdit,
    entityId: defaultValues?.id,
    createFn: async (data) => (await apiData(postApiV1AdminPages({ body: toCreatePageInput(data) }))).page,
    updateFn: (data) => {
      if (!data.revision || !Number.isInteger(data.revision) || data.revision < 1) {
        throw new SaveNotCompleted(t("reloadToSave")).as("refused");
      }
      return apiData(putApiV1AdminPagesById({
        path: { id: data.id },
        body: { expectedRevision: data.revision, ...toUpdatePageInput(data) },
      })).then(({ page }) => page);
    },
    invalidateKeys: [
      queryKeys.pages.list(),
      ...(isEdit && defaultValues?.id ? [queryKeys.pages.detail(defaultValues.id)] : []),
    ],
    onSuccess: (result) => {
      const mutation = result as Partial<PageDto>;
      if (!isEdit && mutation.id) {
        if (isArticle) {
          void navigate({
            to: "/admin/articles/$articleId/edit",
            params: { articleId: mutation.id },
            replace: true,
          });
        } else {
          void navigate({
            to: "/admin/pages/$pageId/edit",
            params: { pageId: mutation.id },
            replace: true,
          });
        }
      }
    },
    onError: (error, message) => {
      if (error instanceof AdminApiResponseError && error.code === "page_revision_conflict") throw new SaveConflict(t("conflict"));
      if (!message.includes("slug already exists")) return undefined;
      form.setError("slug", { type: "server", message: t("addressTaken") });
      return t("addressTaken");
    },
  });

  const changePublicationMode = useCallback(
    (mode: PagePublicationMode) => {
      form.setValue("publicationMode", mode, { shouldDirty: true, shouldValidate: true });
      if (mode === "draft" || mode === "published") {
        form.setValue("publishedAt", null, { shouldDirty: true, shouldValidate: true });
        return;
      }
      const current = form.getValues("publishedAt");
      form.setValue(
        "publishedAt",
        current && current.getTime() > Date.now() ? current : defaultPageScheduleDate(),
        { shouldDirty: true, shouldValidate: true },
      );
    },
    [form],
  );

  const draft = form.watch();
  const saved = form.formState.defaultValues as PageFormInput;
  const shown = canSave ? draft : saved;
  const { title, slug, content, excerpt } = shown;
  const autoHandle = useAutoHandle(title ?? "", isArticle ? "post" : "page");
  const publicationMode = canSave && canPublish ? draft.publicationMode : saved.publicationMode;
  const committedSlug = defaultValues?.slug;
  const isCommittedLivePage = isEdit && Boolean(committedSlug) && defaultValues?.publicationMode === "published";
  // A page on an address the store itself owns shows nowhere: say so instead of "visible", and offer no link to it.
  const savedUnreachable = Boolean(committedSlug) && pageIsShadowedByStoreRoute(contentType, committedSlug!);
  const typedUnreachable = Boolean(slug) && pageIsShadowedByStoreRoute(contentType, slug!);

  return (
    <FormContainer
      presenceKey={isEdit && defaultValues?.id ? presenceKey("page", defaultValues.id) : null}
      heading={isEdit ? defaultValues?.title || t(isArticle ? "blogPost" : "page") : t(isArticle ? "addBlogPost" : "addPage")}
      unsavedLabel={isEdit ? undefined : t(isArticle ? "unsavedBlogPost" : "unsavedPage")}
      savedMessage={t(isEdit ? (isArticle ? "blogPostSaved" : "pageSaved") : isArticle ? "blogPostCreated" : "pageCreated")}
      actions={isEdit && defaultValues?.id && !isArticle ? <AppActionsMenu target="page" id={defaultValues.id} /> : undefined}
      isSubmitting={isSubmitting}
      backUrl={backUrl ?? (isArticle ? "/admin/articles" : "/admin/pages")}
      canSave={canSave}
      form={form}
      onSave={submitEntity}
      savedValues={(result) => {
        const saved = result as Partial<PageDto>;
        return { ...(saved.id ? { id: saved.id } : {}), revision: saved.revision };
      }}
      reload={isEdit && defaultValues?.id ? async () => {
        const latest = await queryClient.fetchQuery({ ...pageQueryOptions(defaultValues.id!), staleTime: 0 });
        rebaseForm(form, copyValues(form.formState.defaultValues as PageFormInput), toPageFormValues(latest) as PageFormInput);
      } : undefined}
    >
      {/* The fieldset remains a backstop for independently permissioned app extensions. */}
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Card>
            <CardContent className="space-y-4 pt-4">
              <RecordField control={form.control} name="title" label={t("title")} readOnly={!canSave} saved={saved.title}>
                {(field) => <Input placeholder={t(isArticle ? "titlePlaceholder_article" : "titlePlaceholder_page")} {...field} />}
              </RecordField>
              <RichTextRecordField
                control={form.control} name="content" label={t("content")} empty="" searched
                placeholder={t(isArticle ? "contentPlaceholder_article" : "contentPlaceholder_page")} readOnly={!canSave} saved={saved.content}
              />
              {isArticle ? (
                <RecordField control={form.control} name="excerpt" label={t("excerpt")} help={t("excerptHelp")} readOnly={!canSave} saved={saved.excerpt}>
                  {(field) => <Textarea rows={3} maxLength={500} value={field.value ?? ""} onChange={(event) => field.onChange(event.target.value || null)} />}
                </RecordField>
              ) : null}
            </CardContent>
          </Card>

          <RecordImageCard
            control={form.control} name="featuredImage" title={t("image")} readOnly={!canSave} saved={saved.featuredImage}
            triggerLabel={t("chooseImage")} changeTriggerLabel={t("changeImage")} placeholder={t("noImage")}
          />

          {isEdit && committedSlug && slug === committedSlug && pageIsShadowedByStoreRoute(contentType, committedSlug) ? (
            <Alert variant="warning" role="note">
              <AlertTitle>{t("addressShadowedTitle")}</AlertTitle>
              <AlertDescription>{t("addressShadowed")}</AlertDescription>
            </Alert>
          ) : null}

          <RecordSearchListing
            resource={isArticle ? "blogPost" : "page"} title={title} summary={isArticle ? excerpt : null} text={content} readOnly={!canSave} slugPath={pathFor}
            autoHandle={!isEdit && !slug ? autoHandle : undefined}
          />
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>{t("visibility")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <RecordField
                control={form.control} name="publicationMode" label={t("visibility")} titled
                help={t(draft.publicationMode === "published" ? (typedUnreachable ? "notReachableHelp" : "visibleHelp") : draft.publicationMode === "scheduled" ? "scheduledHelp" : "draftHelp")}
                readOnly={!canSave || !canPublish}
                saved={t(saved.publicationMode === "published" ? (savedUnreachable ? "notReachable" : "visible") : saved.publicationMode === "scheduled" ? "scheduled" : "draft")}
                savedHelp={canSave && !canPublish ? t("publishPermission") : savedUnreachable && saved.publicationMode === "published" ? t("notReachableHelp") : undefined}
              >
                {(field) => (
                  <SearchableSelect
                    triggerRef={field.ref} onBlur={field.onBlur} value={field.value} ariaLabel={t("visibility")} triggerClassName="w-full"
                    onValueChange={(value) => changePublicationMode(value as PagePublicationMode)}
                    options={[{ value: "draft", label: t("draft") }, { value: "published", label: t("visible") }, { value: "scheduled", label: t("scheduled") }]}
                  />
                )}
              </RecordField>
              {publicationMode === "scheduled" ? (
                <RecordField
                  control={form.control} name="publishedAt" label={t("publishAt")} readOnly={!canSave || !canPublish}
                  saved={saved.publishedAt ? formatDateTime(saved.publishedAt, { dateStyle: "medium", timeStyle: "short" }) : null}
                >
                  {(field) => (
                    <Input
                      type="datetime-local" value={toDateTimeLocalValue(field.value)} min={toDateTimeLocalValue(new Date())}
                      onChange={(event) => field.onChange(event.target.value ? new Date(event.target.value) : null)}
                    />
                  )}
                </RecordField>
              ) : null}
              {isCommittedLivePage && committedSlug && !savedUnreachable ? (
                <ViewOnStoreButton path={pathFor(committedSlug)} label={t("viewOnStore")} />
              ) : null}
            </CardContent>
          </Card>

          {isArticle ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("organization")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <RecordField control={form.control} name="author" label={t("author")} readOnly={!canSave} saved={saved.author}>
                  {(field) => <Input value={field.value ?? ""} onChange={(event) => field.onChange(event.target.value || null)} />}
                </RecordField>
                <RecordField
                  control={form.control} name="tags" label={t("tags")} help={t("tagsHelp")}
                  readOnly={!canSave} saved={formatList(saved.tags ?? [], getLocale())}
                >
                  {(field) => <ArticleTagsInput value={field.value} onChange={field.onChange} />}
                </RecordField>
              </CardContent>
            </Card>
          ) : null}

          <Card>
            <CardHeader>
              <CardTitle>{t("layout")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {(isArticle ? (["hideHeader", "hideFooter"] as const) : (["hideTitle", "hideHeader", "hideFooter"] as const)).map(
                (name) => (
                  <FormField
                    key={name}
                    control={form.control}
                    name={name}
                    render={({ field }) => !canSave ? <ReadOnlyValue label={t(name)} value={t(saved[name] ? "yes" : "no")} /> : (
                      <ChoiceField
                        id={`page-${name}`}
                        label={t(name)}
                        control={<Checkbox id={`page-${name}`} checked={field.value} onCheckedChange={(checked) => field.onChange(checked === true)} />}
                      />
                    )}
                  />
                ),
              )}
            </CardContent>
          </Card>
          {isEdit && defaultValues?.id && !isArticle ? (
            <LazyCustomFieldsCard ownerType="page" ownerId={defaultValues.id} canEdit={canSave} />
          ) : null}
          {isEdit && defaultValues?.id && !isArticle ? <AppResourceCards target="page" id={defaultValues.id} /> : null}
        </div>
      </div>
    </FormContainer>
  );
}
