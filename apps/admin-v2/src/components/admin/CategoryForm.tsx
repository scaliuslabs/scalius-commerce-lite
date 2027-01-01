import { STOREFRONT_RECORD_PICTURES } from "@scalius/shared/storefront-theme/record-pictures";
import { useNavigate } from "@tanstack/react-router";
import { SideColumn } from "~/components/admin/resource/Page";
import { presenceKey } from "~/lib/realtime/store";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm, useWatch, type Control } from "react-hook-form";
import { FormField } from "../ui/form";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { SearchableSelect } from "../ui/searchable-select";
import { CategoryAttributeSetCard } from "@/components/admin/catalog/CategoryAttributeSetCard";
import { FormContainer } from "@/components/admin/shared/FormContainer";
import { RecordField, RecordImageCard, RichTextRecordField, ViewOnStoreButton } from "@/components/admin/shared/record-fields";
import { RecordSearchListing } from "@/components/admin/search-listing/RecordSearchListing";
import { SaveConflict, SaveNotCompleted } from "@/components/admin/shared/SaveBar";
import { useAutoHandle } from "~/lib/handle-spelling";
import { useTranslateMenuItem } from "@/components/admin/translations/TranslateMenuItem";
import { postApiV1AdminCategories, putApiV1AdminCategoriesById } from "@scalius/api-client/sdk";
import { apiData, type ApiBody, type ApiResult } from "@/lib/api";
import { categoryFormOptionsQueryOptions, categoryQueryOptions, type CategoryDetail } from "@/lib/api-query-options/categories";
import { categoryPathLabel, indexCategories } from "@/lib/category-tree";
import { parentChoices } from "@/lib/category-parent-choices";
import { categoryFormSchema, type CategoryFormInput, type CategoryFormValues } from "@/lib/form-schemas";
import { useCatalogActionPermissions } from "@/hooks/use-catalog-action-permissions";
import { useEntityFormSubmit } from "@/hooks/use-entity-form-submit";
import { queryKeys } from "@/lib/query-keys";
import { readAdminApiErrorCode } from "@/lib/admin-api-error";
import { readCategoryRevisionConflict } from "@/lib/admin-api-conflicts";
import { useMessages } from "~/i18n";
import { layoutMessages } from "~/i18n/layouts";
import { LayoutCard } from "./layouts/LayoutCard";
import { LayoutField } from "./layouts/LayoutField";
import { layoutCategories } from "./layouts/layout-categories";
import { categoryFormMessages } from "~/i18n/category-form";
import { LazyCustomFieldsCard } from "./custom-fields/LazyCustomFieldsCard";
import { AppActionsMenu } from "./apps/ui/AppActionsMenu";
import { AppResourceCards } from "./apps/ui/AppResourceCards";
import { richTextOrNull } from "~/lib/rich-text-value";
import { Field, ReadOnlyValue } from "~/components/ui/field";

interface CategoryFormProps {
  defaultValues?: Partial<CategoryFormValues>;
  isEdit?: boolean;
  publishReadiness?: CategoryDetail["publishReadiness"];
}

type CategoryInput = Omit<ApiBody<typeof putApiV1AdminCategoriesById>, "expectedRevision" | "status">;
/** A category write's answer: the category as saved. */
type SavedCategory = ApiResult<typeof putApiV1AdminCategoriesById>["category"];
function toCategoryInput(values: CategoryFormValues): CategoryInput {
  const { image } = values;
  return {
    name: values.name,
    description: values.description,
    content: values.content,
    slug: values.slug,
    metaTitle: values.metaTitle,
    metaDescription: values.metaDescription,
    canonicalPath: values.canonicalPath,
    noIndex: values.noIndex,
    excludeFromSitemap: values.excludeFromSitemap,
    parentId: values.parentId,
    layout: values.layout,
    productLayout: values.productLayout,
    image: image
      ? {
          id: image.id,
          url: image.url,
          filename: image.filename,
          size: image.size,
          createdAt: image.createdAt.toISOString(),
        }
      : null,
  };
}

/** The saved category as editor values (its image as the file picker's value). */
export function categoryFormValues(category: CategoryDetail) {
  return {
    ...category,
    image: category.imageUrl
      ? { id: `temp_${category.id}`, url: category.imageUrl, filename: category.imageUrl.split("/").pop() || "", size: 0, createdAt: new Date(0) }
      : null,
  };
}

export function CategoryForm({ defaultValues, isEdit = false, publishReadiness }: CategoryFormProps) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const t = useMessages(categoryFormMessages);
  const { categories: categoryActions } = useCatalogActionPermissions();
  const canSave = isEdit ? categoryActions.canEdit : categoryActions.canCreate;
  const translateItem = useTranslateMenuItem("category", isEdit ? defaultValues?.id : undefined);

  const form = useForm<CategoryFormInput, unknown, CategoryFormValues>({
    resolver: zodResolver(categoryFormSchema),
    defaultValues: {
      name: "",
      // Live when saved, as a new product and collection are.
      status: "published",
      slug: "",
      metaTitle: null,
      metaDescription: null,
      canonicalPath: null,
      noIndex: false,
      excludeFromSitemap: false,
      image: null,
      parentId: null,
      layout: null,
      productLayout: null,
      ...defaultValues,
      description: richTextOrNull(defaultValues?.description),
      content: richTextOrNull(defaultValues?.content),
    },
  });

  const { isSubmitting, handleSubmit: submitEntity } = useEntityFormSubmit<CategoryFormValues>({
    isEdit,
    entityId: defaultValues?.id,
    // An empty address is made from the name on the server, with a number added if it is taken.
    createFn: async (data) => (await apiData(postApiV1AdminCategories({
      body: { status: data.status, ...toCategoryInput(data), slug: data.slug || undefined },
    }))).category,
    updateFn: (data, changed) => {
      if (!data.revision || !Number.isInteger(data.revision) || data.revision < 1) {
        throw new SaveNotCompleted(t("reloadToSave")).as("refused");
      }
      // The API asks for these with every change, and clears a canonical path left out.
      const { name, description, slug, metaTitle, metaDescription, canonicalPath, image } = toCategoryInput(data);
      const alwaysSent = { name, description, slug, metaTitle, metaDescription, canonicalPath, image };
      return apiData(putApiV1AdminCategoriesById({
        path: { id: data.id },
        body: { expectedRevision: data.revision, status: data.status, ...alwaysSent, ...changed(toCategoryInput) },
      })).then(({ category }) => category);
    },
    invalidateKeys: [
      queryKeys.categories.list(),
      queryKeys.categories.formOptions(),
      queryKeys.collections.categoryOptions(),
      ...(isEdit && defaultValues?.id ? [queryKeys.categories.detail(defaultValues.id)] : []),
    ],
    onSuccess: (result) => {
      const mutation = result as Partial<SavedCategory>;
      if (!isEdit && mutation.id) {
        void navigate({
          to: "/admin/categories/$categoryId/edit",
          params: { categoryId: mutation.id },
          replace: true,
        });
      }
    },
    onError: (error, message) => {
      if (readCategoryRevisionConflict(error)) throw new SaveConflict(t("conflict"));
      if (readAdminApiErrorCode(error) === "category_placement_refused") {
        form.setError("parentId", { type: "server", message: t("placementRefused") });
        return t("placementRefused");
      }
      const address = message.includes("exists in trash")
        ? t("addressInTrash")
        : message.includes("slug already exists")
          ? t("addressTaken")
          : undefined;
      if (address) form.setError("slug", { type: "server", message: address });
      return address;
    },
  });

  const draft = form.watch();
  const saved = form.formState.defaultValues as CategoryFormInput;
  const shown = canSave ? draft : saved;
  const { name, slug, status, description } = shown;
  const autoHandle = useAutoHandle(name ?? "", "category");
  const committedStatus = defaultValues?.status ?? "draft";
  // An active category with no active products shows an empty page on the store.
  const staysEmpty = status === "published" && (publishReadiness?.eligibleProductCount ?? 0) === 0;

  return (
    <FormContainer
      presenceKey={isEdit && defaultValues?.id ? presenceKey("category", defaultValues.id) : null}
      heading={isEdit ? defaultValues?.name || t("category") : t("addCategory")}
      actions={isEdit && defaultValues?.id ? <AppActionsMenu target="category" id={defaultValues.id} extraItems={translateItem} /> : undefined}
      isSubmitting={isSubmitting}
      backUrl="/admin/categories"
      canSave={canSave}
      form={form}
      onSave={submitEntity}
      savedValues={(result) => {
        const saved = result as Partial<SavedCategory>;
        return { ...(saved.id ? { id: saved.id } : {}), revision: saved.revision, status: saved.status };
      }}
      record={isEdit ? defaultValues as CategoryFormInput : undefined}
      latest={isEdit && defaultValues?.id
        ? async () => categoryFormValues(await queryClient.fetchQuery({ ...categoryQueryOptions(defaultValues.id!), staleTime: 0 }))
        : undefined}
      unsavedLabel={isEdit ? undefined : t("unsavedCategory")}
      savedMessage={t("saved")}
    >
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Card>
            <CardContent className="space-y-4 pt-4">
              <RecordField control={form.control} name="name" label={t("name")} readOnly={!canSave} saved={saved.name}>
                {(field) => <Input placeholder={t("namePlaceholder")} maxLength={100} {...field} />}
              </RecordField>
              <RichTextRecordField
                control={form.control} name="description" label={t("description")} placeholder={t("descriptionPlaceholder")}
                readOnly={!canSave} saved={saved.description} searched
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("belowProducts")}</CardTitle>
            </CardHeader>
            <CardContent>
              <RichTextRecordField
                control={form.control} name="content" label={t("belowProducts")} titled placeholder={t("belowProductsPlaceholder")}
                readOnly={!canSave} saved={saved.content}
              />
            </CardContent>
          </Card>

          <RecordImageCard
            control={form.control} name="image" title={t("image")} size={STOREFRONT_RECORD_PICTURES.category} description={t("imageHelp")} readOnly={!canSave} saved={saved.image}
            triggerLabel={t("chooseImage")} changeTriggerLabel={t("changeImage")} placeholder={t("noImage")}
          />

          {isEdit && defaultValues?.id ? (
            <CategoryAttributeSetCard categoryId={defaultValues.id} canEdit={canSave} />
          ) : null}

          {isEdit && defaultValues?.id ? (
            <LazyCustomFieldsCard ownerType="category" ownerId={defaultValues.id} canEdit={canSave} />
          ) : null}
          {isEdit && defaultValues?.id ? <AppResourceCards target="category" id={defaultValues.id} /> : null}

          <RecordSearchListing
            resource="category" title={name} text={description} readOnly={!canSave} ownAddressOnly slugPath={(value) => `/categories/${value}`}
            autoHandle={!isEdit && !slug ? autoHandle : undefined}
          />
        </div>

        <SideColumn first={
          <Card>
            <CardHeader>
              <CardTitle>{t("status")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <RecordField
                control={form.control} name="status" label={t("status")} titled
                help={<>
                  {t(status === "published" ? "activeHelp" : status === "internal" ? "hiddenHelp" : "draftHelp")}
                  {staysEmpty ? <span className="block text-warning">{t("staysEmpty")}</span> : null}
                </>}
                readOnly={!canSave} saved={t(saved.status === "published" ? "active" : saved.status === "internal" ? "hidden" : "draft")}
              >
                {(field) => (
                  <SearchableSelect
                    value={field.value} onValueChange={field.onChange} ariaLabel={t("status")}
                    triggerRef={field.ref} onBlur={field.onBlur} triggerClassName="w-full"
                    options={[{ value: "published", label: t("active") }, { value: "draft", label: t("draft") }, { value: "internal", label: t("hidden") }]}
                  />
                )}
              </RecordField>
              {isEdit && committedStatus === "published" && defaultValues?.slug ? (
                <ViewOnStoreButton path={`/categories/${defaultValues.slug}`} label={t("viewOnStore")} />
              ) : null}
            </CardContent>
          </Card>
        }>
          <Card>
            <CardHeader>
              <CardTitle>{t("organization")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <FormField
                control={form.control}
                name="parentId"
                render={({ field, fieldState }) => (
                  <ParentCategorySelect
                    selfId={defaultValues?.id}
                    name={name ?? ""}
                    value={canSave ? field.value ?? null : saved.parentId ?? null}
                    onChange={field.onChange}
                    readOnly={!canSave}
                    error={fieldState.error?.message}
                  />
                )}
              />
            </CardContent>
          </Card>
          <FormField control={form.control} name="layout" render={({ field }) => (
            <LayoutCard
              kind="collection" value={(canSave ? field.value : saved.layout) ?? null} onChange={field.onChange} readOnly={!canSave}
              path={saved.id && saved.slug && saved.status === "published" ? `/categories/${saved.slug}` : null}
            >
              <ProductsLayout control={form.control} saved={saved} readOnly={!canSave} />
            </LayoutCard>
          )} />
        </SideColumn>
      </div>
    </FormContainer>
  );
}

/** The layout of the products in the category; without one they follow the categories above it. */
function ProductsLayout({ control, saved, readOnly }: { control: Control<CategoryFormInput, unknown, CategoryFormValues>; saved: CategoryFormInput; readOnly: boolean }) {
  const t = useMessages(layoutMessages);
  const { data } = useQuery(categoryFormOptionsQueryOptions());
  const parentId = useWatch({ control, name: "parentId" });
  const above = layoutCategories(readOnly ? saved.parentId : parentId, data?.categories ?? []);
  return (
    <FormField
      control={control}
      name="productLayout"
      render={({ field }) => (
        <LayoutField
          kind="product"
          label={t("productsLayout")}
          help={t("productsLayoutHelp")}
          value={(readOnly ? saved.productLayout : field.value) ?? null}
          onChange={field.onChange}
          {...(above.length > 0 ? { follows: { categories: above, label: "sameAsParent" as const } } : {})}
          readOnly={readOnly}
        />
      )}
    />
  );
}

/**
 * The category this one sits under, named by its path. Its own subtree and
 * places that would make a fifth level are left out (the server refuses them).
 */
function ParentCategorySelect({ selfId, name, value, onChange, readOnly, error }: {
  error?: string;
  selfId?: string;
  name: string;
  value: string | null;
  onChange: (value: string | null) => void;
  readOnly?: boolean;
}) {
  const t = useMessages(categoryFormMessages);
  const { data } = useQuery(categoryFormOptionsQueryOptions());
  const categories = data?.categories ?? [];
  const byId = indexCategories(categories);
  const options = parentChoices(selfId, categories).map((category) => ({
    value: category.id,
    label: categoryPathLabel(category.id, byId),
    keywords: [category.name],
    description: category.status === "published" ? undefined : t(category.status === "internal" ? "hidden" : "draft"),
  }));
  const parentPath = value ? categoryPathLabel(value, byId) : "";
  const ownName = name.trim() || t("thisCategory");
  if (readOnly) return <ReadOnlyValue label={t("parentCategory")} value={value ? parentPath || value : t("topLevel")} />;
  return (
    <Field
      id="category-parent"
      label={t("parentCategory")}
      help={t("path", { path: parentPath ? `${parentPath} › ${ownName}` : ownName })}
      error={error}
    >
      <SearchableSelect
        value={value ?? ""}
        options={options}
        selectedLabel={parentPath || undefined}
        clearable
        triggerClassName="w-full"
        placeholder={t("topLevel")}
        searchPlaceholder={t("searchCategories")}
        emptyMessage={t("noCategoriesFound")}
        onValueChange={(next) => onChange(next || null)}
      />
    </Field>
  );
}
