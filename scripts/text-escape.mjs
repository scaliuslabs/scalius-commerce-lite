// Escapers for text a script writes into other text: a regular expression,
// or a JavaScript string in generated code. One place, so no script carries
// its own half-escape (one that leaves a backslash or `<` alone).

/** `text` as a regular-expression source that matches it literally (the backslash is escaped with the rest). */
export function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const UNSAFE_IN_CODE = {
  "<": "\\u003C",
  ">": "\\u003E",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
  "\0": "\\0",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
};

/**
 * `value` as a quoted JavaScript string literal safe to write into generated
 * code that may later sit in a `<script>` element or a template: quotes,
 * backslashes and control characters by JSON.stringify, then `<`, `>` and the
 * two line separators as unicode escapes, so the text can never close a tag
 * or end a line. The literal evaluates to `String(value)`.
 */
export function jsStringLiteral(value) {
  return JSON.stringify(String(value)).replace(/[<>\b\f\n\r\t\0\u2028\u2029]/g, (char) => UNSAFE_IN_CODE[char]);
}

/**
 * `html` as plain text: tags removed until none is left (one pass can leave
 * `<script` behind from `<<b>script>`), then any stray angle bracket dropped,
 * so the result holds no markup. For seed and report text, never for a page.
 */
export function plainTextFromHtml(html) {
  let text = String(html);
  for (let previous = ""; previous !== text;) {
    previous = text;
    text = text.replace(/<[^<>]*>/g, "");
  }
  return text.replace(/[<>]/g, "").trim();
}
