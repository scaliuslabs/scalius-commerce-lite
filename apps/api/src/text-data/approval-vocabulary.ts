// The approval page's English words for the API's approval summary
// (../agent-access/summary-rows.ts): the `en` tables of
// packages/shared/src/agent-approval-{actions,fields,values}.ts, parsed from a
// Text module (../generated/approval-vocabulary.gen.txt, `pnpm regen`),
// instead of both languages' literals compiled at every isolate start.
// text-data.test.ts proves the copy equals the source.
// A Text module: a string, not compiled at isolate start.
import vocabulary from "../generated/approval-vocabulary.gen.txt";

interface ApprovalVocabulary {
  /** Operation id to its action phrase. */
  actions: Readonly<Record<string, string>>;
  /** Field key (or parent.key) to its label. */
  fields: Readonly<Record<string, string>>;
  /** `key=value` (or `parent.key=value`) to its label. */
  values: Readonly<Record<string, string>>;
}

/** The English vocabulary. */
export const APPROVAL_VOCABULARY_EN: ApprovalVocabulary = JSON.parse(vocabulary);
