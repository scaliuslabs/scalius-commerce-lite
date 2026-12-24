// The parts the record editors (brand, category, page, collection)
// have in common, bound to the form their page provides.
import { useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { useFormContext, useFormState, useWatch, type Control, type ControllerRenderProps, type FieldPath, type FieldValues } from "react-hook-form";
import type { MediaFile } from "~/components/admin/media-manager";
import { SearchListingCard, type SearchListingCardProps } from "~/components/admin/search-listing/SearchListingCard";
import { SearchTextField } from "~/components/admin/search/SearchTextField";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Field, ReadOnlyValue } from "~/components/ui/field";
import { FormField } from "~/components/ui/form";
import { RichContent } from "~/components/ui/rich-content";
import { DeferredTiptapEditor } from "~/components/ui/tiptap/DeferredTiptapEditor";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";
import { getPlainText } from "~/lib/format-utils";
import { richTextOrNull } from "~/lib/rich-text-value";
import { FormImageUploadField } from "./FormImageUploadField";

interface RecordFieldProps<TValues extends FieldValues, TName extends FieldPath<TValues>, TTransformed extends FieldValues> {
  // The control of a form whose saved values differ from its typed ones.
  control: Control<TValues, unknown, TTransformed>;
  name: TName;
  label: string;
  /** The card's title already names the field; its label then shows only when it is read-only. */
  titled?: boolean;
  help?: ReactNode;
  /** Without the save permission: this in place of the control, as `saved`. */
  readOnly: boolean;
  saved: ReactNode;
  savedHelp?: ReactNode;
  numeric?: boolean;
  children: (field: ControllerRenderProps<TValues, TName>) => ReactNode;
}

/** One value of a record: its label, help and error around a control, or the saved value to read. */
export function RecordField<TValues extends FieldValues, TName extends FieldPath<TValues>, TTransformed extends FieldValues = TValues>({
  control, name, label, titled, help, readOnly, saved, savedHelp, numeric, children,
}: RecordFieldProps<TValues, TName, TTransformed>) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field, fieldState }) => readOnly ? <ReadOnlyValue label={label} value={saved} help={savedHelp} numeric={numeric} /> : (
        <Field label={titled ? undefined : label} help={help} error={fieldState.error?.message}>{children(field)}</Field>
      )}
    />
  );
}

/** A record's rich text; `searched` text says when it runs past what search reads. */
export function RichTextRecordField<TValues extends FieldValues, TTransformed extends FieldValues = TValues>({
  control, name, label, titled, placeholder, readOnly, saved, searched = false, empty = null,
}: Pick<RecordFieldProps<TValues, FieldPath<TValues>, TTransformed>, "control" | "name" | "label" | "titled" | "readOnly"> & {
  placeholder: string;
  saved: string | null | undefined;
  searched?: boolean;
  /** What the form holds for no text. */
  empty?: null | "";
}) {
  return (
    <FormField
      control={control}
      name={name}
      render={({ field, fieldState }) => readOnly ? <ReadOnlyValue label={label} value={saved ? <RichContent content={saved} /> : null} /> : (
        <SearchTextField html={searched ? field.value : null} label={titled ? undefined : label} error={fieldState.error?.message}>
          <DeferredTiptapEditor
            content={field.value ?? ""}
            onChange={(html) => field.onChange(empty === null ? richTextOrNull(html) : html)}
            placeholder={placeholder}
            ariaLabel={label}
            compact
          />
        </SearchTextField>
      )}
    />
  );
}

/** The stored address and the file's own are the same image, whichever the record kept. */
const sameImage = (a: MediaFile | null | undefined, b: MediaFile | null | undefined) => Boolean(a && b) && (a!.id === b!.id || a!.url === b!.url);

/** A record's one image. Choosing the saved image again is no change, and shows the file as Files has it. */
export function RecordImageCard<TValues extends FieldValues, TTransformed extends FieldValues = TValues>({
  control, name, title, readOnly, saved, triggerLabel, changeTriggerLabel, placeholder, aspectRatio,
}: Pick<RecordFieldProps<TValues, FieldPath<TValues>, TTransformed>, "control" | "name" | "readOnly"> &
  Pick<Parameters<typeof FormImageUploadField>[0], "triggerLabel" | "changeTriggerLabel" | "placeholder" | "aspectRatio"> & {
    title: string;
    saved: MediaFile | null | undefined;
  }) {
  const [picked, setPicked] = useState<MediaFile | null>(null);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <FormField
          control={control}
          name={name}
          render={({ field, fieldState }) => (
            <Field error={fieldState.error?.message}>
              <FormImageUploadField
                value={readOnly ? saved : sameImage(picked, field.value) ? picked : field.value}
                readOnly={readOnly}
                onChange={(file) => {
                  setPicked(file);
                  field.onChange(sameImage(file, saved) ? saved : file);
                }}
                aspectRatio={aspectRatio}
                triggerLabel={triggerLabel}
                changeTriggerLabel={changeTriggerLabel}
                placeholder={placeholder}
              />
            </Field>
          )}
        />
      </CardContent>
    </Card>
  );
}

/** Opens the saved record on the store. */
export function ViewOnStoreButton({ path, label }: { path: string; label: string }) {
  const { getStorefrontPath } = useStorefrontUrl();
  return (
    <Button type="button" variant="outline" asChild>
      <a href={getStorefrontPath(path)} target="_blank" rel="noreferrer">
        <ExternalLink />
        {label}
      </a>
    </Button>
  );
}

interface SearchFields extends FieldValues {
  slug?: string;
  metaTitle?: string | null;
  metaDescription?: string | null;
  canonicalPath?: string | null;
  noIndex?: boolean;
}

/**
 * The record's "Search engine listing" card, bound to the form's search
 * fields. Records addressed by id (collections) have no `slugPath`.
 */
export function RecordSearchListing({ title, summary, text, slugPath, ownAddressOnly = false, readOnly = false, validate = false, ...card }: {
  title: string | null | undefined;
  /** What an empty search description shows: a summary written for it, else the record's own text. */
  summary?: string | null;
  text: string | null | undefined;
  /** Where a slug lives on the store. */
  slugPath?: (slug: string) => string;
  /** A main address can only be the record's own (brands, categories): any set follows a new slug. */
  ownAddressOnly?: boolean;
  readOnly?: boolean;
  /** Check the title, description and hiding as they are typed, not only the slug. */
  validate?: boolean;
} & Pick<SearchListingCardProps, "resource" | "path" | "autoHandle">) {
  const form = useFormContext<SearchFields>();
  const typed = useWatch({ control: form.control, name: ["slug", "metaTitle", "metaDescription", "noIndex"] });
  const { errors, defaultValues } = useFormState({ control: form.control });
  const [slug, metaTitle, metaDescription, noIndex] = readOnly
    ? [defaultValues?.slug, defaultValues?.metaTitle, defaultValues?.metaDescription, defaultValues?.noIndex]
    : typed;
  const edit = { shouldDirty: true, shouldValidate: validate };
  return (
    <SearchListingCard
      {...card}
      value={{ title: metaTitle ?? "", description: metaDescription ?? "", ...(slugPath ? { handle: slug ?? "" } : {}), hidden: noIndex === true }}
      onChange={(next) => {
        if (readOnly) return;
        if (next.title !== undefined) form.setValue("metaTitle", next.title || null, edit);
        if (next.description !== undefined) form.setValue("metaDescription", next.description || null, edit);
        if (next.hidden !== undefined) form.setValue("noIndex", next.hidden, edit);
        if (next.handle === undefined || !slugPath) return;
        // A main address that pointed at the record's old address follows it.
        const main = form.getValues("canonicalPath");
        if (ownAddressOnly ? main !== null : main === slugPath(form.getValues("slug") ?? "")) form.setValue("canonicalPath", slugPath(next.handle), { shouldDirty: true });
        form.setValue("slug", next.handle, { shouldDirty: true, shouldValidate: true });
      }}
      fallbackTitle={title ?? ""}
      fallbackDescription={summary || getPlainText(text ?? null, 320)}
      errors={{ title: errors.metaTitle?.message, description: errors.metaDescription?.message, handle: errors.slug?.message }}
      disabled={readOnly}
    />
  );
}
