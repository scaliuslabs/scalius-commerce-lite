import React from "react";
import { presenceKey } from "~/lib/realtime/store";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm, useWatch } from "react-hook-form";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  postApiV1AdminCollections,
  putApiV1AdminCollectionsById,
} from "@scalius/api-client/sdk";
import { FormContainer } from "~/components/admin/shared/FormContainer";
import { RecordSearchListing } from "~/components/admin/search-listing/RecordSearchListing";
import { SaveConflict, SaveNotCompleted } from "~/components/admin/shared/SaveBar";
import { normalizeCollectionConfig } from "@scalius/core/modules/collections/browser";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { useTranslateMenuItem } from "~/components/admin/translations/TranslateMenuItem";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { useMessages } from "~/i18n";
import { catalogMessages } from "~/i18n/catalog";
import { collectionFormMessages } from "~/i18n/collection-form";
import { resourceMessages } from "~/i18n/resource";
import { apiData } from "~/lib/api";
import { collectionQueryOptions, type CollectionDetail } from "~/lib/api-query-options/collections";
import { queryKeys } from "~/lib/query-keys";
import { StatusBadge } from "../resource/StatusBadge";
import { CollectionContentSection } from "./CollectionContentSection";
import { FormField } from "~/components/ui/form";
import { LayoutCard } from "../layouts/LayoutCard";
import { LayoutSettingsSection } from "./LayoutSettingsSection";
import { ProductSelectionSection } from "./ProductSelectionSection";
import {
  collectionFormSchema,
  MAX_MEMBERSHIP_IDS,
  type CollectionFormInput,
  type CollectionFormProps,
  type CollectionFormValues,
  type Product,
} from "./types";
import { LazyCustomFieldsCard } from "../custom-fields/LazyCustomFieldsCard";
import { AppActionsMenu } from "../apps/ui/AppActionsMenu";
import { AppResourceCards } from "../apps/ui/AppResourceCards";
import { richTextOrNull } from "~/lib/rich-text-value";
import { sortedUniqueStrings, type ChangedBody } from "~/lib/form-values";

const DEFAULT_CONFIG = {
  source: "manual" as const,
  categoryIds: [] as string[],
  productIds: [] as string[],
  maxProducts: 8,
  title: "",
  subtitle: "",
} as const;

const EMPTY_PRODUCTS: Product[] = [];

/** The saved collection as editor values. */
export function collectionFormValues(collection: CollectionDetail) {
  const config = normalizeCollectionConfig(collection.config);
  return {
    id: collection.id,
    version: collection.revision,
    name: collection.name,
    description: collection.description,
    content: collection.content,
    presentation: collection.presentation,
    isActive: collection.isActive,
    canonicalPath: collection.canonicalPath,
    noIndex: collection.noIndex,
    excludeFromSitemap: collection.excludeFromSitemap,
    layout: collection.layout,
    metaTitle: collection.metaTitle,
    metaDescription: collection.metaDescription,
    config: { ...config, categoryIds: sortedUniqueStrings(config.categoryIds) },
  };
}

/** The body carries the fields only: the form's id and version name the record. */
function toCollectionInput({ id: _id, version: _version, ...fields }: CollectionFormValues) {
  return { ...fields, config: { ...fields.config, featuredProductId: fields.config.featuredProductId || "" } };
}

/**
 * The collection editor. Main column: title and description, products,
 * search engine listing. Side column: status and homepage.
 */
export function CollectionForm({
  categories,
  products = EMPTY_PRODUCTS,
  defaultValues,
  isEdit = false,
}: CollectionFormProps) {
  const navigate = useNavigate();
  const t = useMessages(catalogMessages);
  const tf = useMessages(collectionFormMessages);
  const tr = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const { collections: collectionActions } = useCatalogActionPermissions();
  const canSave = isEdit ? collectionActions.canEdit : collectionActions.canCreate;
  const translateItem = useTranslateMenuItem("collection", isEdit ? defaultValues?.id : undefined);
  const [knownProducts, setKnownProducts] = React.useState<Product[]>(products);
  const [isSubmitting, setIsSubmitting] = React.useState(false);
  const form = useForm<CollectionFormInput, unknown, CollectionFormValues>({
    resolver: zodResolver(collectionFormSchema),
    defaultValues: {
      name: "",
      presentation: "grid",
      // As a new product: what a merchant makes, buyers see, unless they choose otherwise.
      isActive: true,
      canonicalPath: null,
      noIndex: false,
      excludeFromSitemap: false,
      layout: null,
      metaTitle: null,
      metaDescription: null,
      ...defaultValues,
      config: {
        ...DEFAULT_CONFIG,
        ...defaultValues?.config,
        categoryIds: sortedUniqueStrings(defaultValues?.config?.categoryIds ?? []),
      },
      description: richTextOrNull(defaultValues?.description),
      content: richTextOrNull(defaultValues?.content),
    },
  });

  const [selectedSource, selectedCategoryIds, selectedProductIds, name, description, canonicalPath] = useWatch({
    control: form.control,
    name: ["config.source", "config.categoryIds", "config.productIds", "name", "description", "canonicalPath"],
  });

  const rememberProducts = React.useCallback((incoming: Product[]) => {
    setKnownProducts((current) => {
      const byId = new Map(current.map((product) => [product.id, product]));
      for (const product of incoming) byId.set(product.id, product);
      return Array.from(byId.values());
    });
  }, []);
  const rememberProduct = React.useCallback((product: Product) => rememberProducts([product]), [rememberProducts]);

  React.useEffect(() => rememberProducts(products), [products, rememberProducts]);

  const loadingName = tf("loadingName");
  const selectedProducts = React.useMemo(() => {
    const byId = new Map(knownProducts.map((product) => [product.id, product]));
    return selectedProductIds.map((id) => byId.get(id) ?? { id, name: loadingName });
  }, [knownProducts, selectedProductIds, loadingName]);

  const saveCollection = async (values: CollectionFormValues, changed: ChangedBody<CollectionFormValues>) => {
    if (
      values.isActive &&
      values.config.source === "dynamic" &&
      categories.some((category) =>
        values.config.categoryIds.includes(category.id) &&
        category.status !== "published")
    ) {
      form.setError("config.categoryIds", { type: "validate", message: tf("publishCategories") });
      throw new SaveNotCompleted(tf("publishCategories"));
    }
    setIsSubmitting(true);
    try {
      let savedCollectionId: string;
      let saved: { id: string; version: number };
      if (isEdit) {
        const entityId = defaultValues?.id || values.id;
        const expectedVersion = values.version || defaultValues?.version;
        if (!entityId || !expectedVersion) throw new SaveNotCompleted(tr("saveFailedHelp"));
        const { config, ...fields } = changed(toCollectionInput);
        const result = await apiData(putApiV1AdminCollectionsById({
          path: { id: entityId },
          // The products and layout merge field by field too.
          body: { ...fields, ...(config ? { config: changed((from) => toCollectionInput(from).config) } : {}), expectedRevision: expectedVersion },
        })).catch((error: unknown) => {
          if (error instanceof AdminApiResponseError && error.code === "collection_revision_conflict") throw new SaveConflict();
          throw error;
        });
        saved = { id: result.collection.id, version: result.collection.revision };
        savedCollectionId = entityId;
      } else {
        const { collection } = await apiData(postApiV1AdminCollections({ body: toCollectionInput(values) }));
        saved = { id: collection.id, version: collection.revision };
        savedCollectionId = collection.id;
      }

      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.collections.list() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.collections.byIds() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.collections.formOptions() }),
        ...(isEdit
          ? [queryClient.invalidateQueries({ queryKey: queryKeys.collections.detail(savedCollectionId) })]
          : []),
      ]);

      if (!isEdit) {
        void navigate({
          to: "/admin/collections/$collectionId/edit",
          params: { collectionId: savedCollectionId },
          replace: true,
        });
      }
      return saved;
    } finally {
      setIsSubmitting(false);
    }
  };

  const setIds = React.useCallback(
    (name: "config.categoryIds" | "config.productIds", ids: string[]) =>
      form.setValue(name, name === "config.categoryIds" ? sortedUniqueStrings(ids) : ids, { shouldDirty: true, shouldValidate: true }),
    [form],
  );

  const addCategory = React.useCallback((categoryId: string) => {
    const current = form.getValues("config.categoryIds");
    if (current.length < MAX_MEMBERSHIP_IDS && !current.includes(categoryId)) {
      setIds("config.categoryIds", [...current, categoryId]);
    }
  }, [form, setIds]);

  const removeCategory = React.useCallback((categoryId: string) => {
    setIds("config.categoryIds", form.getValues("config.categoryIds").filter((id) => id !== categoryId));
  }, [form, setIds]);

  const addProducts = React.useCallback((newProducts: Product[]) => {
    rememberProducts(newProducts);
    const current = form.getValues("config.productIds");
    const next = [...current];
    for (const product of newProducts) {
      if (next.length < MAX_MEMBERSHIP_IDS && !next.includes(product.id)) next.push(product.id);
    }
    if (next.length !== current.length) setIds("config.productIds", next);
  }, [form, rememberProducts, setIds]);

  const removeProduct = React.useCallback((productId: string) => {
    setIds("config.productIds", form.getValues("config.productIds").filter((id) => id !== productId));
  }, [form, setIds]);

  const moveProduct = React.useCallback((productId: string, direction: -1 | 1) => {
    const current = form.getValues("config.productIds");
    const from = current.indexOf(productId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= current.length) return;
    const reordered = [...current];
    [reordered[from], reordered[to]] = [reordered[to]!, reordered[from]!];
    setIds("config.productIds", reordered);
  }, [form, setIds]);

  return (
    <FormContainer
      presenceKey={isEdit && defaultValues?.id ? presenceKey("collection", defaultValues.id) : null}
      badge={isEdit ? <StatusBadge status={defaultValues?.isActive ? "active" : "draft"} className="shrink-0">{t(defaultValues?.isActive ? "active" : "draft")}</StatusBadge> : null}
      heading={isEdit ? defaultValues?.name || t("collection") : t("addCollection")}
      actions={isEdit && defaultValues?.id ? <AppActionsMenu target="collection" id={defaultValues.id} extraItems={translateItem} /> : undefined}
      isSubmitting={isSubmitting}
      backUrl="/admin/collections"
      canSave={canSave}
      form={form}
      onSave={saveCollection}
      savedValues={(result) => result as Partial<CollectionFormInput>}
      record={isEdit ? defaultValues as CollectionFormInput : undefined}
      latest={isEdit && defaultValues?.id
        ? async () => collectionFormValues(await queryClient.fetchQuery({ ...collectionQueryOptions(defaultValues.id!), staleTime: 0 }))
        : undefined}
      unsavedLabel={isEdit ? undefined : tf("unsavedCollection")}
      savedMessage={tf("saved")}
    >
      <div className="grid min-w-0 gap-4 lg:grid-cols-3 lg:items-start">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <CollectionContentSection form={form} readOnly={!canSave} />
          <ProductSelectionSection
            form={form}
            selectedSource={selectedSource}
            categories={categories}
            selectedProducts={selectedProducts}
            selectedCategoryIds={selectedCategoryIds}
            selectedProductIds={selectedProductIds}
            addCategory={addCategory}
            removeCategory={removeCategory}
            addProducts={addProducts}
            removeProduct={removeProduct}
            moveProduct={moveProduct}
          />
          <RecordSearchListing
            resource="collection" title={name} text={description} readOnly={!canSave} validate
            path={canonicalPath || (defaultValues?.id ? `/collections/${defaultValues.id}` : null)}
          />
          {isEdit && defaultValues?.id ? (
            <LazyCustomFieldsCard ownerType="collection" ownerId={defaultValues.id} canEdit={canSave} />
          ) : null}
          {isEdit && defaultValues?.id ? <AppResourceCards target="collection" id={defaultValues.id} /> : null}
        </div>
        <LayoutSettingsSection
          form={form}
          knownProducts={knownProducts}
          selectedCategoryIds={selectedSource === "dynamic" ? selectedCategoryIds : []}
          onProductDiscovered={rememberProduct}
          layout={(
            <FormField control={form.control} name="layout" render={({ field }) => (
              <LayoutCard
                kind="collection" value={(canSave ? field.value : defaultValues?.layout) ?? null} onChange={field.onChange} readOnly={!canSave}
                path={defaultValues?.id && defaultValues.isActive ? `/collections/${defaultValues.id}` : null}
              />
            )} />
          )}
        />
      </div>
    </FormContainer>
  );
}
