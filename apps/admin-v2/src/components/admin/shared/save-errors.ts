// The ways a save says it did not go through, apart from the bar that shows
// them: a hook or a dialog that throws one does not load the bar.
import { translate } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { saveBarMessages } from "~/i18n/save-bar";
import { MerchantError } from "~/lib/merchant-error";

/**
 * Why the last save failed, so the bar and banner offer the one action that
 * helps: fix the fields (`validation`), try again (`connection`: offline, no
 * answer, a fault on our side), reload what someone else saved (`conflict`),
 * or read why it was refused (`refused`: no permission, the record is gone,
 * signed out), which no edit or retry fixes.
 */
export type SaveFailureKind = "validation" | "connection" | "conflict" | "refused";

/**
 * A save that failed after the editor already showed the merchant why.
 * `lines` lists every problem for the save banner (one per field).
 */
export class SaveNotCompleted extends MerchantError {
  /**
   * `focus` maps a line to the control it is about: the banner turns that line
   * into a link that moves focus there.
   */
  constructor(
    message = translate(resourceMessages, "saveFailed"),
    readonly lines: string[] = [message],
    readonly focus: Record<string, () => void> = {},
  ) {
    super(message);
    this.name = "SaveNotCompleted";
  }

  /**
   * Keeps the failure these lines explain, so the bar still names what kind it
   * was: a dropped connection says Retry, someone else's save says Reload,
   * and only a problem in the form says to fix it.
   */
  because(cause: unknown): this {
    this.cause = cause;
    return this;
  }

  /** The kind when the editor knows it without an error underneath, e.g. `refused` for a read-only record. */
  failure?: SaveFailureKind;

  as(kind: SaveFailureKind): this {
    this.failure = kind;
    return this;
  }
}

/**
 * The save lost to a newer saved version (someone else, or another tab, saved
 * first). With a `reload` on the entry the banner offers to load the latest
 * and keep the merchant's edits, as for a settings revision conflict.
 */
export class SaveConflict extends SaveNotCompleted {
  constructor(message = translate(saveBarMessages, "conflict"), lines?: string[]) {
    super(message, lines);
    this.name = "SaveConflict";
    this.failure = "conflict";
  }
}

/**
 * The form's own check refused the save and marked its fields: Save names
 * each of them, as for `problems`, instead of saying that something failed.
 */
export class SaveNeedsFixes extends SaveNotCompleted {}
