import { STOREFRONT_RECORD_PICTURES } from "@scalius/shared/storefront-theme/record-pictures";
import { presenceKey } from "~/lib/realtime/store";
import { SideColumn } from "~/components/admin/resource/Page";
import { useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { useHandleSpelling } from "~/lib/handle-spelling";
import { postApiV1AdminBrands, putApiV1AdminBrandsById } from "@scalius/api-client/sdk";
import { Card, CardContent, CardHeader, CardTitle } from "../ui/card";
import { FormField } from "../ui/form";
import { Input } from "../ui/input";
import { NumberInput } from "../ui/number-input";
import { SearchableSelect } from "../ui/searchable-select";
import { FormContainer } from "@/components/admin/shared/FormContainer";
import { RecordField, RecordImageCard, RichTextRecordField, ViewOnStoreButton } from "@/components/admin/shared/record-fields";
import { RecordSearchListing } from "@/components/admin/search-listing/RecordSearchListing";
import { SaveConflict, SaveNotCompleted } from "@/components/admin/shared/SaveBar";
import { useCatalogActionPermissions } from "@/hooks/use-catalog-action-permissions";
import { useEntityFormSubmit } from "@/hooks/use-entity-form-submit";
import { apiData } from "@/lib/api";
import { brandQueryOptions, type BrandDetail } from "@/lib/api-query-options/brands";
import { brandFormSchema, type BrandFormInput, type BrandFormValues } from "@/lib/brand-form-schema";
import { queryKeys } from "@/lib/query-keys";
import { readAdminApiErrorCode } from "@/lib/admin-api-error";
import { formatNumber, useMessages } from "~/i18n";
import { brandMessages } from "~/i18n/brands";
import { LayoutCard } from "./layouts/LayoutCard";
import { LazyCustomFieldsCard } from "./custom-fields/LazyCustomFieldsCard";
import { AppActionsMenu } from "./apps/ui/AppActionsMenu";
import { AppResourceCards } from "./apps/ui/AppResourceCards";
import { richTextOrNull } from "~/lib/rich-text-value";

/** The saved brand as editor values (the logo as the file picker's value). */
export function brandFormValues(brand: BrandDetail): BrandFormInput {
  return {
    id: brand.id,
    revision: brand.revision,
    status: brand.status,
    name: brand.name,
    description: richTextOrNull(brand.description),
    slug: brand.slug,
    logo: brand.logo
      ? {
          id: brand.logo.mediaId,
          url: brand.logo.url,
          filename: brand.logo.url.split("/").pop() || "",
          size: 0,
          altText: brand.logo.alt,
          width: brand.logo.width,
          height: brand.logo.height,
          createdAt: new Date(0),
        }
      : null,
    sortOrder: brand.sortOrder,
    metaTitle: brand.metaTitle,
    metaDescription: brand.metaDescription,
    canonicalPath: brand.canonicalPath,
    noIndex: brand.noIndex,
    excludeFromSitemap: brand.excludeFromSitemap,
    layout: brand.layout,
  };
}

function toBrandInput(values: BrandFormValues) {
  return {
    name: values.name,
    description: values.description,
    logoMediaId: values.logo?.id ?? null,
    sortOrder: values.sortOrder,
    metaTitle: values.metaTitle,
    metaDescription: values.metaDescription,
    canonicalPath: values.canonicalPath,
    noIndex: values.noIndex,
    excludeFromSitemap: values.excludeFromSitemap,
    layout: values.layout,
    status: values.status,
  };
}

/** Shopify's resource editor for a brand: name, story, logo, search listing; status on the side. */
export function BrandForm({ defaultValues }: { defaultValues?: BrandFormInput }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const t = useMessages(brandMessages);
  // Brands share the category permissions (API route permissions).
  const { categories: can } = useCatalogActionPermissions();
  const isEdit = Boolean(defaultValues?.id);
  const canSave = isEdit ? can.canEdit : can.canCreate;

  const form = useForm<BrandFormInput, unknown, BrandFormValues>({
    resolver: zodResolver(brandFormSchema),
    defaultValues: {
      status: "draft",
      name: "",
      description: null,
      slug: "",
      logo: null,
      sortOrder: 0,
      metaTitle: null,
      metaDescription: null,
      canonicalPath: null,
      noIndex: false,
      excludeFromSitemap: false,
      layout: null,
      ...defaultValues,
    },
  });

  const { isSubmitting, handleSubmit } = useEntityFormSubmit<BrandFormValues>({
    isEdit,
    entityId: defaultValues?.id,
    // An empty address is made from the name on the server, with a number added if it is taken.
    createFn: async (data) => (await apiData(postApiV1AdminBrands({ body: { ...toBrandInput(data), slug: data.slug || undefined } }))).brand,
    updateFn: (data, changed) => {
      if (!data.revision) throw new SaveNotCompleted(t("reloadToSave")).as("refused");
      return apiData(putApiV1AdminBrandsById({
        path: { id: data.id },
        // The API asks for the name, address and status with every change, and clears a canonical path left out.
        body: {
          name: data.name, slug: data.slug, status: data.status, canonicalPath: data.canonicalPath,
          ...changed(toBrandInput), expectedRevision: data.revision,
        },
      })).then(({ brand }) => brand);
    },
    invalidateKeys: [
      queryKeys.brands.list(),
      queryKeys.brands.formOptions(),
      ...(defaultValues?.id ? [queryKeys.brands.detail(defaultValues.id)] : []),
    ],
    onSuccess: (result) => {
      const saved = result as Partial<BrandDetail>;
      if (!isEdit && saved.id) {
        void navigate({ to: "/admin/brands/$brandId/edit", params: { brandId: saved.id }, replace: true });
      }
    },
    onError: (error, message) => {
      if (readAdminApiErrorCode(error) === "brand_revision_conflict") throw new SaveConflict(t("conflict"));
      if (message.includes("slug already exists")) {
        form.setError("slug", { type: "server", message: t("addressTaken") });
        return t("addressTaken");
      }
      return undefined;
    },
  });

  const draft = form.watch();
  const saved = form.formState.defaultValues as BrandFormInput;
  const shown = canSave ? draft : saved;
  const { name, slug, status, description } = shown;
  const nameSpelling = useHandleSpelling(name ?? "");
  const committed = defaultValues?.status === "published" && defaultValues.slug;

  return (
    <FormContainer
      presenceKey={defaultValues?.id ? presenceKey("brand", defaultValues.id) : null}
      heading={isEdit ? defaultValues?.name || t("brand") : t("addBrand")}
      actions={isEdit && defaultValues?.id ? <AppActionsMenu target="brand" id={defaultValues.id} /> : undefined}
      isSubmitting={isSubmitting}
      backUrl="/admin/brands"
      canSave={canSave}
      form={form}
      onSave={handleSubmit}
      savedValues={(result) => {
        const saved = result as Partial<BrandDetail>;
        return { ...(saved.id ? { id: saved.id } : {}), ...(saved.slug ? { slug: saved.slug } : {}), revision: saved.revision, status: saved.status };
      }}
      record={defaultValues}
      latest={defaultValues?.id
        ? async () => brandFormValues(await queryClient.fetchQuery({ ...brandQueryOptions(defaultValues.id!), staleTime: 0 }))
        : undefined}
      unsavedLabel={isEdit ? undefined : t("unsaved")}
      savedMessage={t("saved")}
    >
      <div className="grid min-w-0 grid-cols-1 gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Card>
            <CardContent className="space-y-4 pt-4">
              <RecordField control={form.control} name="name" label={t("name")} readOnly={!canSave} saved={saved.name}>
                {(field) => <Input placeholder={t("namePlaceholder")} maxLength={120} {...field} />}
              </RecordField>
              <RichTextRecordField
                control={form.control} name="description" label={t("description")} placeholder={t("descriptionPlaceholder")}
                readOnly={!canSave} saved={saved.description}
              />
            </CardContent>
          </Card>

          <RecordImageCard
            control={form.control} name="logo" title={t("logo")} size={STOREFRONT_RECORD_PICTURES.brand} readOnly={!canSave} saved={saved.logo} aspectRatio="aspect-3/2"
            triggerLabel={t("chooseLogo")} changeTriggerLabel={t("changeLogo")} placeholder={t("noLogo")}
          />

          <RecordSearchListing
            resource="brand" title={name} text={description} readOnly={!canSave} ownAddressOnly slugPath={(value) => `/brands/${value}`}
            autoHandle={!isEdit && !slug && name?.trim() ? (nameSpelling ? nameSpelling.toHandle(name) || "brand" : "") : undefined}
          />
        </div>

        <SideColumn first={
          <Card>
            <CardHeader>
              <CardTitle>{t("status")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <RecordField
                control={form.control} name="status" label={t("status")} titled help={t(status === "published" ? "activeHelp" : "draftHelp")}
                readOnly={!canSave} saved={t(saved.status === "published" ? "active" : "draft")}
              >
                {(field) => (
                  <SearchableSelect
                    value={field.value} onValueChange={field.onChange} ariaLabel={t("status")}
                    triggerRef={field.ref} onBlur={field.onBlur} triggerClassName="w-full"
                    options={[{ value: "published", label: t("active") }, { value: "draft", label: t("draft") }]}
                  />
                )}
              </RecordField>
              {committed ? <ViewOnStoreButton path={`/brands/${committed}`} label={t("viewOnStore")} /> : null}
            </CardContent>
          </Card>
        }>
          <FormField control={form.control} name="layout" render={({ field }) => (
            <LayoutCard
              kind="collection" value={(canSave ? field.value : saved.layout) ?? null} onChange={field.onChange} readOnly={!canSave}
              path={committed ? `/brands/${committed}` : null}
            />
          )} />
          <Card>
            <CardHeader>
              <CardTitle>{t("sortOrder")}</CardTitle>
            </CardHeader>
            <CardContent>
              <RecordField
                control={form.control} name="sortOrder" label={t("sortOrder")} titled help={t("sortOrderHelp")}
                readOnly={!canSave} saved={formatNumber(saved.sortOrder ?? 0)} numeric
              >
                {(field) => (
                  <NumberInput integer aria-label={t("sortOrder")} value={field.value} onValueChange={(next) => field.onChange(next ?? 0)} onBlur={field.onBlur} />
                )}
              </RecordField>
            </CardContent>
          </Card>
          {defaultValues?.id ? <LazyCustomFieldsCard ownerType="brand" ownerId={defaultValues.id} canEdit={canSave} /> : null}
          {defaultValues?.id ? <AppResourceCards target="brand" id={defaultValues.id} /> : null}
        </SideColumn>
      </div>
    </FormContainer>
  );
}
