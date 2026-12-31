// The parts the record editors (brand, category, page, collection)
// have in common, bound to the form their page provides.
import { useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { type Control, type ControllerRenderProps, type FieldPath, type FieldValues } from "react-hook-form";
import type { MediaFile } from "~/components/admin/media-manager";
import { SearchTextField } from "~/components/admin/search/SearchTextField";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "~/components/ui/card";
import { Field, ReadOnlyValue } from "~/components/ui/field";
import { FormField } from "~/components/ui/form";
import { RichContent } from "~/components/ui/rich-content";
import { DeferredTiptapEditor } from "~/components/ui/tiptap/DeferredTiptapEditor";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";
import { richTextOrNull } from "~/lib/rich-text-value";
import { useMessages } from "~/i18n";
import { pictureMessages } from "~/i18n/pictures";
import type { StorefrontPictureSize } from "@scalius/shared/storefront-theme/record-pictures";
import { PictureSize } from "../online-store/pictures/PictureSize";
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
  control, name, title, description, readOnly, saved, triggerLabel, changeTriggerLabel, placeholder, aspectRatio, size,
}: Pick<RecordFieldProps<TValues, FieldPath<TValues>, TTransformed>, "control" | "name" | "readOnly"> &
  Pick<Parameters<typeof FormImageUploadField>[0], "triggerLabel" | "changeTriggerLabel" | "placeholder" | "aspectRatio"> & {
    title: string;
    /** Where buyers see it. */
    description?: string;
    saved: MediaFile | null | undefined;
    /** The size a picture for this thing is best made in. */
    size?: StorefrontPictureSize;
  }) {
  const pictures = useMessages(pictureMessages);
  const [picked, setPicked] = useState<MediaFile | null>(null);
  return (
    <Card>
      <CardHeader>
        <div className="flex items-baseline justify-between gap-2"><CardTitle>{title}</CardTitle>{size ? <PictureSize size={size} /> : null}</div>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent>
        <FormField
          control={control}
          name={name}
          render={({ field, fieldState }) => {
            const shown: MediaFile | null | undefined = readOnly ? saved : sameImage(picked, field.value) ? picked : field.value;
            return (
            <Field error={fieldState.error?.message}>
              <FormImageUploadField
                value={shown}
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
              {size && shown?.width && shown.width < size.width / 2 ? <p role="status" className="text-body text-warning">{pictures("problem_small")}</p> : null}
            </Field>
            );
          }}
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
