import { useImperativeHandle, type Ref } from "react";
import { useCreateDraft, type CreateDraftOptions } from "./use-create-draft";

export interface CreateDraftKeeperProps<T> extends CreateDraftOptions<T> {
  /** For a page without a save scope, which says itself that the record was created. */
  handle?: Ref<{ clear: () => void }>;
}

/** `useCreateDraft` as a component, so a form can load it on demand (`LazyCreateDraft`). Renders the offer outside a save scope. */
export function CreateDraftKeeper<T>({ handle, ...props }: CreateDraftKeeperProps<T>) {
  const { offer, clear } = useCreateDraft(props);
  useImperativeHandle(handle, () => ({ clear }), [clear]);
  return offer;
}
