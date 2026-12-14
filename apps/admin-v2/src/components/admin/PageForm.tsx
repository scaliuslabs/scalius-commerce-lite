import { useCallback, useState } from "react";
import { SearchTextField } from "~/components/admin/search/SearchTextField";
import { presenceKey } from "~/lib/realtime/store";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { ExternalLink } from "lucide-react";
import { FormField } from "../ui/form";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { RichContent } from "../ui/rich-content";
import { SearchableSelect } from "../ui/searchable-select";
import { DeferredTiptapEditor } from "@/components/ui/tiptap/DeferredTiptapEditor";
import { FormContainer } from "@/components/admin/shared/FormContainer";
import { SaveConflict, SaveNotCompleted } from "@/components/admin/shared/SaveBar";
import { copyValues, rebaseForm } from "@/components/admin/shared/use-form-save-bar";
import { pageQueryOptions, type PageDto } from "@/lib/api-query-options/pages";
import { toPageFormValues } from "@/lib/page-form-values";
import { FormImageUploadField } from "@/components/admin/shared/FormImageUploadField";
import { SearchListingCard } from "@/components/admin/search-listing/SearchListingCard";
import { useAutoHandle } from "~/lib/handle-spelling";
import { useStorefrontUrl } from "@/hooks/use-storefront-url";
import { postApiV1AdminPages, putApiV1AdminPagesById } from "@scalius/api-client/sdk";
import { apiData } from "@/lib/api";
import { AdminApiResponseError } from "@/lib/admin-api-error";
import { pageFormSchema, type PageFormInput, type PageFormValues } from "@/lib/form-schemas";
import { getPlainText } from "@/lib/format-utils";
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
import { Field, ChoiceField, ReadOnlyValue } from "~/components/ui/field";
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
  const { getStorefrontPath } = useStorefrontUrl();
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
  const errors = form.formState.errors;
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
              <FormField
                control={form.control}
                name="title"
                render={({ field, fieldState }) => !canSave ? <ReadOnlyValue label={t("title")} value={saved.title} /> : (
                  <Field label={t("title")} error={fieldState.error?.message}>
                    <Input placeholder={t(isArticle ? "titlePlaceholder_article" : "titlePlaceholder_page")} {...field} />
                  </Field>
                )}
              />
              <FormField
                control={form.control}
                name="content"
                render={({ field, fieldState }) => !canSave ? <ReadOnlyValue label={t("content")} value={saved.content ? <RichContent content={saved.content} /> : null} /> : (
                  <SearchTextField html={field.value} label={t("content")} error={fieldState.error?.message}>
                    <DeferredTiptapEditor
                      content={field.value}
                      onChange={field.onChange}
                      placeholder={t(isArticle ? "contentPlaceholder_article" : "contentPlaceholder_page")}
                      ariaLabel={t("content")}
                      compact
                    />
                  </SearchTextField>
                )}
              />
              {isArticle ? (
                <FormField
                  control={form.control}
                  name="excerpt"
                  render={({ field, fieldState }) => !canSave ? <ReadOnlyValue label={t("excerpt")} value={saved.excerpt} /> : (
                    <Field label={t("excerpt")} help={t("excerptHelp")} error={fieldState.error?.message}>
                      <Textarea
                        rows={3}
                        maxLength={500}
                        value={field.value ?? ""}
                        onChange={(event) => field.onChange(event.target.value || null)}
                      />
                    </Field>
                  )}
                />
              ) : null}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("image")}</CardTitle>
            </CardHeader>
            <CardContent>
              <FormField
                control={form.control}
                name="featuredImage"
                render={({ field, fieldState }) => (
                  <Field error={fieldState.error?.message}>
                    <FormImageUploadField
                      value={canSave ? field.value : saved.featuredImage}
                      readOnly={!canSave}
                      onChange={field.onChange}
                      triggerLabel={t("chooseImage")}
                      changeTriggerLabel={t("changeImage")}
                      placeholder={t("noImage")}
                    />
                  </Field>
                )}
              />
            </CardContent>
          </Card>

          {isEdit && committedSlug && slug === committedSlug && pageIsShadowedByStoreRoute(contentType, committedSlug) ? (
            <Alert variant="warning" role="note">
              <AlertTitle>{t("addressShadowedTitle")}</AlertTitle>
              <AlertDescription>{t("addressShadowed")}</AlertDescription>
            </Alert>
          ) : null}

          <SearchListingCard
            resource={isArticle ? "blogPost" : "page"}
            value={{
              title: shown.metaTitle ?? "",
              description: shown.metaDescription ?? "",
              handle: slug ?? "",
              hidden: shown.noIndex === true,
            }}
            autoHandle={!isEdit && !slug ? autoHandle : undefined}
            onChange={(next) => {
              if (next.title !== undefined) {
                form.setValue("metaTitle", next.title || null, { shouldDirty: true });
              }
              if (next.description !== undefined) {
                form.setValue("metaDescription", next.description || null, { shouldDirty: true });
              }
              if (next.handle !== undefined) {
                // A main address that pointed at this page's old address follows it.
                if (form.getValues("canonicalPath") === pathFor(form.getValues("slug"))) {
                  form.setValue("canonicalPath", pathFor(next.handle), { shouldDirty: true });
                }
                form.setValue("slug", next.handle, { shouldDirty: true, shouldValidate: true });
              }
              if (next.hidden !== undefined) {
                form.setValue("noIndex", next.hidden, { shouldDirty: true });
              }
            }}
            fallbackTitle={title ?? ""}
            fallbackDescription={(isArticle && excerpt) || getPlainText(content ?? null, 320)}
            errors={{
              title: errors.metaTitle?.message,
              description: errors.metaDescription?.message,
              handle: errors.slug?.message,
            }}
            disabled={!canSave}
          />
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader>
              <CardTitle>{t("visibility")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <FormField
                control={form.control}
                name="publicationMode"
                render={({ field, fieldState }) => !canSave || !canPublish ? <ReadOnlyValue label={t("visibility")} value={t(saved.publicationMode === "published" ? (savedUnreachable ? "notReachable" : "visible") : saved.publicationMode === "scheduled" ? "scheduled" : "draft")} help={canSave && !canPublish ? t("publishPermission") : savedUnreachable && saved.publicationMode === "published" ? t("notReachableHelp") : undefined} /> : (
                  <Field
                    help={!canPublish
                      ? t("publishPermission")
                      : t(field.value === "published" ? (typedUnreachable ? "notReachableHelp" : "visibleHelp") : field.value === "scheduled" ? "scheduledHelp" : "draftHelp")}
                    error={fieldState.error?.message}
                  >
                    <SearchableSelect
                      triggerRef={field.ref}
                      onBlur={field.onBlur}
                      value={field.value}
                      disabled={!canPublish}
                      onValueChange={(value) => changePublicationMode(value as PagePublicationMode)}
                      ariaLabel={t("visibility")}
                      triggerClassName="w-full"
                      options={[{ value: "draft", label: t("draft") }, { value: "published", label: t("visible") }, { value: "scheduled", label: t("scheduled") }]}
                    />
                  </Field>
                )}
              />
              {publicationMode === "scheduled" ? (
                <FormField
                  control={form.control}
                  name="publishedAt"
                  render={({ field, fieldState }) => !canSave || !canPublish ? <ReadOnlyValue label={t("publishAt")} value={saved.publishedAt ? formatDateTime(saved.publishedAt, { dateStyle: "medium", timeStyle: "short" }) : null} /> : (
                    <Field label={t("publishAt")} error={fieldState.error?.message}>
                      <Input
                        type="datetime-local"
                        disabled={!canPublish}
                        value={toDateTimeLocalValue(field.value)}
                        min={toDateTimeLocalValue(new Date())}
                        onChange={(event) => field.onChange(event.target.value ? new Date(event.target.value) : null)}
                      />
                    </Field>
                  )}
                />
              ) : null}
              {isCommittedLivePage && committedSlug && !savedUnreachable ? (
                <Button type="button" variant="outline" asChild>
                  <a href={getStorefrontPath(pathFor(committedSlug))} target="_blank" rel="noopener noreferrer">
                    <ExternalLink />
                    {t("viewOnStore")}
                  </a>
                </Button>
              ) : null}
            </CardContent>
          </Card>

          {isArticle ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("organization")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                <FormField
                  control={form.control}
                  name="author"
                  render={({ field, fieldState }) => !canSave ? <ReadOnlyValue label={t("author")} value={saved.author} /> : (
                    <Field label={t("author")} error={fieldState.error?.message}>
                      <Input value={field.value ?? ""} onChange={(event) => field.onChange(event.target.value || null)} />
                    </Field>
                  )}
                />
                <FormField
                  control={form.control}
                  name="tags"
                  render={({ field, fieldState }) => !canSave ? <ReadOnlyValue label={t("tags")} value={formatList(saved.tags ?? [], getLocale())} /> : (
                    <Field label={t("tags")} help={t("tagsHelp")} error={fieldState.error?.message}>
                      <ArticleTagsInput value={field.value} onChange={field.onChange} />
                    </Field>
                  )}
                />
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
