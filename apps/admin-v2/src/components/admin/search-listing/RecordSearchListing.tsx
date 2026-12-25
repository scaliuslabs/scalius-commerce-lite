import { useFormContext, useFormState, useWatch, type FieldValues } from "react-hook-form";
import { getPlainText } from "~/lib/format-utils";
import { SearchListingCard, type SearchListingCardProps } from "./SearchListingCard";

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
