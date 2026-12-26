// The SDK seal reads emitted declarations, not implementation text. It accepts
// what promise.md calls growth ("a new optional field, operation, event,
// function point, slot, token, error code or list value") and nothing more,
// reading each declaration in one of two ways:
//
// - Data: a shape an app may build as well as read (an interface, a type
//   alias, a function's parameters and result, a zod schema's shape). It
//   grows only by optional members, by members of an open list (string or
//   number literals, one discriminated union, a zod enum, each also when the
//   list may be absent: `| undefined`, `| null`), through containers that
//   only hold it (arrays, `Readonly`, `Partial`, zod's wrappers, a state
//   machine's states), and by optional trailing parameters. A zod object's
//   shape gains only `z.ZodOptional` keys: an added field is optional.
// - Value: a constant (`declare const`) the host made and an app only reads.
//   At its top level an object gains keys and a readonly tuple trailing
//   entries; below it, only where `SDK_CONSTANT_GROWTH` says so, and every
//   other nested object, list and literal stays as it is (a port's required
//   operations: apps implement every one). Inside a value, a type that is not
//   an object or tuple literal (a zod schema, a machine) is read as data.
//
// New exports, declarations and overloads are additive. Anything else needs
// the same explicit acknowledgement as the JSON ABI.
import ts from "typescript";

interface SdkSnapshot {
  exports: unknown;
  files: Map<string, ts.SourceFile>;
}

const printer = ts.createPrinter({ removeComments: true, newLine: ts.NewLineKind.LineFeed });
const printed = new WeakMap<ts.Node, string>();
const print = (node: ts.Node, source: ts.SourceFile) => {
  const known = printed.get(node);
  if (known !== undefined) return known;
  const text = printer.printNode(ts.EmitHint.Unspecified, node, source).trim();
  // Synthesized nodes (a header rebuilt by the factory) are printed once and never seen again: only parsed ones are kept.
  if (node.pos >= 0) printed.set(node, text);
  return text;
};

function parseSnapshot(text: string): SdkSnapshot {
  const sections = text.split(/^\/\/ (packages\/[^\n]+\.d\.ts)\n/gm);
  if (sections.length < 3 || !sections[0]!.startsWith("// Public exports\n")) {
    throw new Error("The SDK declaration snapshot is malformed.");
  }
  const files = new Map<string, ts.SourceFile>();
  for (let i = 1; i < sections.length; i += 2) {
    const path = sections[i]!;
    if (files.has(path)) throw new Error(`Duplicate SDK declaration file: ${path}`);
    files.set(path, ts.createSourceFile(path, sections[i + 1]!, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  }
  const options: ts.CompilerOptions = { noLib: true, noResolve: true };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (path) => files.get(path);
  const diagnostics = ts.createProgram([...files.keys()], options, host).getSyntacticDiagnostics();
  if (diagnostics.length) throw new Error("The SDK declaration snapshot contains malformed TypeScript.");
  return { exports: JSON.parse(sections[0]!.slice("// Public exports\n".length)), files };
}

function retainedExports(before: unknown, after: unknown, path: string, problems: string[]): void {
  if (before !== null && typeof before === "object" && !Array.isArray(before)) {
    if (after === null || typeof after !== "object" || Array.isArray(after)) {
      problems.push(`${path}: the export map changed.`);
      return;
    }
    const now = after as Record<string, unknown>;
    for (const [key, value] of Object.entries(before)) {
      if (!(key in now)) problems.push(`${path}.${key}: the export was removed.`);
      else retainedExports(value, now[key], `${path}.${key}`, problems);
    }
  } else if (before !== after) problems.push(`${path}: the export target changed.`);
}

interface Declaration {
  node: ts.Node;
  text: string;
}

/** Split grouped exports/imports/variables so adding a name never changes an old name. */
function declarations(source: ts.SourceFile): Map<string, Declaration[]> {
  const result = new Map<string, Declaration[]>();
  const add = (name: string, node: ts.Node, text = print(node, source)) => {
    result.set(name, [...(result.get(name) ?? []), { node, text }]);
  };
  // In a declaration file every import and export-from is type-level, so `import { A }` and `import type { A }`
  // (and `{ type A }`, a default, a namespace, `export … from`) say the same; and `./a`, `./a.js` and `./a.d.ts`
  // name one module. A changed module or name stays a change.
  const module = (specifier: ts.Expression) => {
    const text = ts.isStringLiteral(specifier) ? specifier.text : print(specifier, source);
    return JSON.stringify(text.startsWith(".") ? text.replace(/(?:\.d)?\.(?:[mc]?[jt]s)$/, "") : text);
  };
  const named = (entry: ts.ImportSpecifier | ts.ExportSpecifier) => `${entry.propertyName ? `${print(entry.propertyName, source)} as ` : ""}${print(entry.name, source)}`;
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const entry of statement.exportClause.elements) {
        add(`export:${entry.name.text}`, entry, `${named(entry)} from ${statement.moduleSpecifier ? module(statement.moduleSpecifier) : "local"}`);
      }
    } else if (ts.isExportDeclaration(statement) && statement.moduleSpecifier) {
      // `export * from` and `export * as N from`, with or without `type`.
      const as = statement.exportClause && ts.isNamespaceExport(statement.exportClause) ? ` as ${statement.exportClause.name.text}` : "";
      add(`export*${as}:${module(statement.moduleSpecifier)}`, statement, `*${as} from ${module(statement.moduleSpecifier)}`);
    } else if (ts.isImportDeclaration(statement) && statement.importClause) {
      const clause = statement.importClause;
      const from = `from ${module(statement.moduleSpecifier)}`;
      if (clause.name) add(`import:${clause.name.text}`, clause.name, `${from} default`);
      if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const entry of clause.namedBindings.elements) add(`import:${entry.name.text}`, entry, `${from} ${named(entry)}`);
      } else if (clause.namedBindings) {
        add(`import:${clause.namedBindings.name.text}`, clause.namedBindings, `${from} * as ${clause.namedBindings.name.text}`);
      }
    } else if (ts.isVariableStatement(statement)) {
      const prefix = `${statement.modifiers?.map((node) => print(node, source)).join(" ") ?? ""} ${statement.declarationList.flags}`;
      for (const entry of statement.declarationList.declarations) add(`variable:${print(entry.name, source)}`, entry, `${prefix} ${print(entry, source)}`);
    } else if ("name" in statement && statement.name && ts.isIdentifier(statement.name as ts.Node)) {
      add(`${ts.SyntaxKind[statement.kind]}:${(statement.name as ts.Identifier).text}`, statement);
    } else {
      // Export-star, global augmentation and otherwise anonymous declarations
      // are kept verbatim; additions remain harmless separate declarations.
      add(print(statement, source), statement);
    }
  }
  return result;
}

/** A member's key: its name; a call, construct or index signature by its kind (a new overload is one more of it). */
function memberKey(member: ts.TypeElement, source: ts.SourceFile): string {
  if (ts.isCallSignatureDeclaration(member)) return "(call)";
  if (ts.isConstructSignatureDeclaration(member)) return "(new)";
  if (ts.isIndexSignatureDeclaration(member)) return `[${member.parameters.map((parameter) => print(parameter, source)).join(", ")}]`;
  return member.name ? print(member.name, source) : print(member, source);
}

/** A property's modifiers, name and question mark: what a kept property keeps exactly. */
function propertyHeader(node: ts.PropertySignature, source: ts.SourceFile): string {
  return print(ts.factory.updatePropertySignature(node, node.modifiers, node.name, node.questionToken, undefined), source);
}

/** One member kept as data: the same, a property whose type only grew, or a method, call or index signature that only grew. */
function compatibleMember(member: ts.TypeElement, next: ts.TypeElement, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  if (print(member, oldSource) === print(next, newSource)) return true;
  if (ts.isPropertySignature(member) && ts.isPropertySignature(next)) {
    return propertyHeader(member, oldSource) === propertyHeader(next, newSource) && compatibleType(member.type, next.type, oldSource, newSource);
  }
  if (ts.isMethodSignature(member) && ts.isMethodSignature(next)) {
    return print(member.name, oldSource) === print(next.name, newSource) && !!member.questionToken === !!next.questionToken
      && compatibleSignature(member, next, oldSource, newSource);
  }
  if ((ts.isCallSignatureDeclaration(member) && ts.isCallSignatureDeclaration(next)) || (ts.isConstructSignatureDeclaration(member) && ts.isConstructSignatureDeclaration(next))) {
    return compatibleSignature(member, next, oldSource, newSource);
  }
  if (ts.isIndexSignatureDeclaration(member) && ts.isIndexSignatureDeclaration(next)) {
    const modifiers = (node: ts.IndexSignatureDeclaration, source: ts.SourceFile) => node.modifiers?.map((modifier) => print(modifier, source)).join(" ") ?? "";
    return modifiers(member, oldSource) === modifiers(next, newSource) && compatibleType(member.type, next.type, oldSource, newSource);
  }
  return false;
}

/**
 * A type apps may construct (an interface, a type alias, a function's result)
 * gains optional members only, at any depth.
 */
function compatibleMembers(
  before: readonly ts.TypeElement[], after: readonly ts.TypeElement[],
  oldSource: ts.SourceFile, newSource: ts.SourceFile,
): boolean {
  const existing = new Set(before.map((member) => memberKey(member, oldSource)));
  if (![...existing].every((key) => keptInOrder(before.filter((member) => memberKey(member, oldSource) === key),
    after.filter((member) => memberKey(member, newSource) === key), (member, next) => compatibleMember(member, next, oldSource, newSource)))) return false;
  // A new required member breaks apps that construct the public type.
  return after.every((member) => existing.has(memberKey(member, newSource)) || !!member.questionToken);
}

/** A signature: what may be one more overload of a key. */
const isSignature = (member: ts.Node) => ts.isMethodSignature(member) || ts.isCallSignatureDeclaration(member) || ts.isConstructSignatureDeclaration(member)
  || ts.isFunctionDeclaration(member) || ts.isMethodDeclaration(member) || ts.isConstructorDeclaration(member);

/**
 * The members of one key (a property, or a method's or function's overloads):
 * each old one stays in its place and only grows, and only overloads follow
 * them. TypeScript resolves a call to the first overload that fits, so a new
 * overload placed before an old one changes what existing calls mean.
 */
function keptInOrder<T extends ts.Node>(was: readonly T[], now: readonly T[], kept: (before: T, after: T) => boolean): boolean {
  return now.length >= was.length && was.every((member, index) => kept(member, now[index]!)) && now.slice(was.length).every(isSignature);
}

/**
 * A type printed with every union's members, and every object type's
 * properties, in one order. TypeScript prints both in the order it happened
 * to create their types, which unrelated code can change (a new literal
 * `"failed"` elsewhere reorders `"unknown" | "failed"`); neither order means
 * anything. Tuples, parameters and overloads keep theirs. A list's members
 * (`(typeof LIST)[number]`, LIST a `declare const` readonly tuple of the
 * same file) read as the union they are, so a union may become a list that
 * then grows at its end.
 */
const canonicalText = new WeakMap<ts.Node, string>();

function canonical(node: ts.TypeNode, source: ts.SourceFile): string {
  const known = canonicalText.get(node);
  if (known !== undefined) return known;
  const text = canonicalOf(node, source);
  canonicalText.set(node, text);
  return text;
}

function canonicalOf(node: ts.TypeNode, source: ts.SourceFile): string {
  const listMembers = (name: string): readonly ts.TypeNode[] | null => {
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const declaration = statement.declarationList.declarations.find((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
      if (declaration?.type) return readonlyTuple(declaration.type);
    }
    return null;
  };
  const result = ts.transform(node, [(context) => (root) => {
    const byText = (a: ts.Node, b: ts.Node) => print(a, source).localeCompare(print(b, source));
    const visit = (child: ts.Node): ts.Node => {
      if (ts.isIndexedAccessTypeNode(child) && child.indexType.kind === ts.SyntaxKind.NumberKeyword) {
        const object = ts.isParenthesizedTypeNode(child.objectType) ? child.objectType.type : child.objectType;
        const members = ts.isTypeQueryNode(object) && ts.isIdentifier(object.exprName) ? listMembers(object.exprName.text) : null;
        if (members?.length) return visit(context.factory.createUnionTypeNode(members));
      }
      const next = ts.visitEachChild(child, visit, context);
      if (ts.isUnionTypeNode(next)) return context.factory.updateUnionTypeNode(next, context.factory.createNodeArray([...next.types].sort(byText)));
      if (ts.isTypeLiteralNode(next) && next.members.every(ts.isPropertySignature)) {
        return context.factory.updateTypeLiteralNode(next, context.factory.createNodeArray([...next.members].sort(byText)));
      }
      return next;
    };
    return ts.visitNode(root, visit) as ts.TypeNode;
  }]);
  try {
    return print(result.transformed[0]!, source);
  } finally {
    result.dispose();
  }
}

/** The same type up to the order TypeScript printed its unions and properties in. */
function sameType(before: ts.TypeNode | undefined, after: ts.TypeNode | undefined, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  if (!before || !after) return before === after;
  return print(before, oldSource) === print(after, newSource) || canonical(before, oldSource) === canonical(after, newSource);
}

function unparenthesized(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unparenthesized(node.type) : node;
}

/** A union's literal members as text (`"a" | "b"`); null when any member is not a string literal. */
function stringLiterals(node: ts.TypeNode): string[] | null {
  const inner = unparenthesized(node);
  const members = ts.isUnionTypeNode(inner) ? inner.types.map(unparenthesized) : [inner];
  const values: string[] = [];
  for (const member of members) {
    if (!ts.isLiteralTypeNode(member) || !ts.isStringLiteral(member.literal)) return null;
    values.push(member.literal.text);
  }
  return values;
}

/** `{ prop: "a" | "b" } & rest…`: a discriminant literal, then the rest of the intersection. */
function discriminated(node: ts.TypeNode, source: ts.SourceFile): { key: string; values: string[]; rest: readonly ts.TypeNode[] } | null {
  const inner = unparenthesized(node);
  if (!ts.isIntersectionTypeNode(inner) || inner.types.length < 2) return null;
  const first = unparenthesized(inner.types[0]!);
  if (!ts.isTypeLiteralNode(first) || first.members.length !== 1) return null;
  const member = first.members[0]!;
  if (!ts.isPropertySignature(member) || member.questionToken || !member.type) return null;
  const values = stringLiterals(member.type);
  return values ? { key: memberKey(member, source), values, rest: inner.types.slice(1) } : null;
}

/**
 * The string literals a union member gives its discriminant `key`: a required
 * property of that name typed with string literals, found in an object
 * literal, in any one part of an intersection, through parentheses, in every
 * member of a union, and behind a same-file interface or alias without type
 * arguments (`PluginUiButton`, `InputBase & { type: "select"; … }`). Null when
 * the member does not give it.
 */
function discriminantValues(node: ts.TypeNode, key: string, source: ts.SourceFile, seen: ReadonlySet<string> = new Set()): string[] | null {
  const inner = unparenthesized(node);
  const fromMembers = (members: readonly ts.TypeElement[]) => {
    const member = members.find((each) => propertyName(each) === key);
    return member && ts.isPropertySignature(member) && !member.questionToken && member.type ? stringLiterals(member.type) : null;
  };
  if (ts.isTypeLiteralNode(inner)) return fromMembers(inner.members);
  if (ts.isIntersectionTypeNode(inner)) {
    const given = inner.types.map((part) => discriminantValues(part, key, source, seen)).filter((values) => values !== null);
    return given.length === 1 ? given[0]! : null;
  }
  if (ts.isUnionTypeNode(inner)) {
    const each = inner.types.map((member) => discriminantValues(member, key, source, seen));
    return each.every((values) => values !== null) ? each.flatMap((values) => values!) : null;
  }
  if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && !inner.typeArguments && !seen.has(inner.typeName.text)) {
    const name = inner.typeName.text;
    const visited = new Set(seen).add(name);
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === name && !statement.typeParameters) return fromMembers(statement.members);
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === name && !statement.typeParameters) return discriminantValues(statement.type, key, source, visited);
    }
  }
  return null;
}

/** The names of the required, string-literal-typed properties an object literal part of `node` holds: its candidate discriminants. */
function literalKeys(node: ts.TypeNode, source: ts.SourceFile, seen: ReadonlySet<string> = new Set()): string[] {
  const inner = unparenthesized(node);
  if (ts.isTypeLiteralNode(inner)) {
    return inner.members.flatMap((member) => (ts.isPropertySignature(member) && !member.questionToken && member.type && stringLiterals(member.type) ? propertyName(member) ?? [] : []));
  }
  if (ts.isIntersectionTypeNode(inner) || ts.isUnionTypeNode(inner)) return inner.types.flatMap((part) => literalKeys(part, source, seen));
  if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && !inner.typeArguments && !seen.has(inner.typeName.text)) {
    const name = inner.typeName.text;
    const visited = new Set(seen).add(name);
    return source.statements.flatMap((statement) => (ts.isTypeAliasDeclaration(statement) && statement.name.text === name ? literalKeys(statement.type, source, visited)
      : ts.isInterfaceDeclaration(statement) && statement.name.text === name ? statement.members.flatMap((member) => (ts.isPropertySignature(member) && !member.questionToken && member.type && stringLiterals(member.type) ? propertyName(member) ?? [] : []))
        : []));
  }
  return [];
}

/** A property's name as written (`c`, `"c"` and `'c'` are one key). */
function propertyName(member: ts.TypeElement): string | null {
  const name = member.name;
  if (!name) return null;
  return ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name) ? name.text : null;
}

/**
 * The property names an intersection part declares: an object literal's, read
 * through parentheses and nested intersections, and the members of a type
 * reference to an interface or object-literal alias of the same file. A part
 * read any other way (an imported or generic type, a union) declares nothing
 * here.
 */
function declaredKeys(node: ts.TypeNode, source: ts.SourceFile, seen: ReadonlySet<string> = new Set()): string[] | null {
  const inner = unparenthesized(node);
  if (ts.isTypeLiteralNode(inner)) return inner.members.flatMap((member) => propertyName(member) ?? []);
  if (ts.isIntersectionTypeNode(inner)) {
    const parts = inner.types.map((part) => declaredKeys(part, source, seen));
    return parts.every((keys) => keys !== null) ? parts.flat() as string[] : null;
  }
  if (ts.isTypeReferenceNode(inner) && ts.isIdentifier(inner.typeName) && !inner.typeArguments) {
    const name = inner.typeName.text;
    // A cycle declares nothing new.
    if (seen.has(name)) return [];
    const visited = new Set(seen).add(name);
    const found = source.statements.flatMap((statement): (string[] | null)[] => {
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === name && !statement.heritageClauses && !statement.typeParameters) {
        return [statement.members.flatMap((member) => propertyName(member) ?? [])];
      }
      return ts.isTypeAliasDeclaration(statement) && statement.name.text === name && !statement.typeParameters ? [declaredKeys(statement.type, source, visited)] : [];
    });
    return found.length > 0 && found.every((keys) => keys !== null) ? found.flat() as string[] : null;
  }
  // An imported, generic, mapped or other part: its keys are not known here.
  return null;
}

/** The property names `after` gained over `before`, through parentheses and same-arity intersections. */
function gainedKeys(before: ts.TypeNode, after: ts.TypeNode): string[] {
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (ts.isTypeLiteralNode(was) && ts.isTypeLiteralNode(now)) {
    const had = new Set(was.members.flatMap((member) => propertyName(member) ?? []));
    return now.members.flatMap((member) => propertyName(member) ?? []).filter((key) => !had.has(key));
  }
  if (ts.isIntersectionTypeNode(was) && ts.isIntersectionTypeNode(now) && was.types.length === now.types.length) {
    return now.types.flatMap((part, index) => gainedKeys(was.types[index]!, part));
  }
  return [];
}

/**
 * An intersection's parts all describe one value: an optional member gained by
 * one part that another part (or `taken`, keys the intersection reserves
 * elsewhere) already declares intersects its two types, usually to `never`,
 * and apps constructing the type can no longer build it.
 */
function gainedKeyCollides(
  before: readonly ts.TypeNode[], after: readonly ts.TypeNode[], newSource: ts.SourceFile, taken: readonly string[] = [],
): boolean {
  return after.some((part, index) => {
    const gained = gainedKeys(before[index]!, part);
    if (gained.length === 0) return false;
    const others = after.flatMap((other, otherIndex) => (otherIndex === index ? [] : [declaredKeys(other, newSource)]));
    // A part whose keys are not known here (an imported or generic type) may declare the gained key: refused, never assumed.
    if (others.some((keys) => keys === null)) return true;
    const reserved = new Set([...taken, ...others.flat() as string[]]);
    return gained.some((key) => reserved.has(key));
  });
}

function compatibleTypeLists(
  before: readonly ts.TypeNode[], after: readonly ts.TypeNode[], oldSource: ts.SourceFile, newSource: ts.SourceFile,
): boolean {
  return before.length === after.length && before.every((node, index) => compatibleType(node, after[index], oldSource, newSource));
}

/** `undefined` or `null`: a union member that says the value may be absent, not a kind of value. */
function isAbsence(node: ts.TypeNode): boolean {
  const inner = unparenthesized(node);
  return inner.kind === ts.SyntaxKind.UndefinedKeyword || (ts.isLiteralTypeNode(inner) && inner.literal.kind === ts.SyntaxKind.NullKeyword);
}

/** A string or number literal type (`"a"`, `3`): a member of an open list, and which kind of list. */
function listLiteralKind(node: ts.TypeNode): "string" | "number" | null {
  const inner = unparenthesized(node);
  if (!ts.isLiteralTypeNode(inner)) return null;
  if (ts.isStringLiteral(inner.literal)) return "string";
  return ts.isNumericLiteral(inner.literal) ? "number" : null;
}

/**
 * A union keeps every member (each may grow, in any order) and, when it is an
 * open list (string or number literals, or one discriminated union, either
 * possibly with `undefined` or `null` beside it), may gain members of its
 * kind: a value it does not know is handled as the reference says, never by
 * an exhaustive switch. A member discriminated by a string literal union
 * (`{ kind: "a" | "b" } & rest`) may also be split into members that
 * partition those literals exactly, each keeping `rest` (and so able to grow
 * it): every old value still belongs to exactly one new member.
 */
function compatibleUnion(
  before: readonly ts.TypeNode[], after: readonly ts.TypeNode[], oldSource: ts.SourceFile, newSource: ts.SourceFile,
): boolean {
  const unmatchedBefore = before.filter((old) => !after.some((next) => compatibleType(old, next, oldSource, newSource)));
  const unmatchedAfter = after.filter((next) => !before.some((old) => compatibleType(old, next, oldSource, newSource)));
  const claimed = new Set<ts.TypeNode>();
  for (const old of unmatchedBefore) {
    const was = discriminated(old, oldSource);
    if (!was) return false;
    const parts = unmatchedAfter.filter((next) => {
      const now = discriminated(next, newSource);
      return now !== null && now.key === was.key && now.values.every((value) => was.values.includes(value))
        && compatibleTypeLists(was.rest, now.rest, oldSource, newSource)
        && !gainedKeyCollides(was.rest, now.rest, newSource, [was.key]);
    });
    const covered = parts.flatMap((next) => discriminated(next, newSource)!.values);
    if (covered.length !== was.values.length || new Set(covered).size !== was.values.length) return false;
    for (const part of parts) claimed.add(part);
  }
  // A gained member is growth only in an open list: a union of string or number literals gaining
  // literals of a kind it holds, or a union discriminated by one key gaining a member of that key; the
  // list may be absent (`| undefined`, `| null`), which it stays. A scalar or an object becoming a union
  // (`boolean | string`), or a value becoming nullable, retypes a value every reader holds: a break.
  const gained = unmatchedAfter.filter((next) => !claimed.has(next));
  const open = before.filter((node) => !isAbsence(node));
  // A union discriminated by one key whose old members give it disjoint values stays so: a kept member may not
  // widen its discriminant onto another's value (`{ type: "a" | "b" } | { type: "b" }`), nor may a gained one.
  const key = open.length >= 2 ? commonDiscriminant(open, oldSource) : undefined;
  if (key !== undefined && disjointDiscriminant(open, key, oldSource)) {
    const now = after.filter((node) => !isAbsence(node));
    const values = now.map((node) => discriminantValues(node, key, newSource));
    // A member of the new union that does not give the key is judged below (only gained members may lack it, and then fail).
    const given = values.flatMap((each) => each ?? []);
    if (new Set(given).size !== given.length) return false;
  }
  if (gained.length === 0) return true;
  if (open.length === 0) return false;
  if (open.every((node) => listLiteralKind(node) !== null)) {
    const kinds = new Set(open.map(listLiteralKind));
    return gained.every((node) => kinds.has(listLiteralKind(node)));
  }
  // A discriminated union of at least two members (a single object type becoming a union retypes the value every
  // reader holds): every old member gives one key string literals (a member may be an object literal, an
  // intersection holding the key in one part, or a same-file alias of either), with no value twice, and each
  // gained member gives that key values no other member of the new union gives.
  if (key === undefined || !disjointDiscriminant(open, key, oldSource)) return false;
  return gained.every((node) => {
    const values = discriminantValues(node, key, newSource);
    if (!values?.length) return false;
    const others = new Set(after.filter((other) => other !== node).flatMap((other) => discriminantValues(other, key, newSource) ?? []));
    return values.every((value) => !others.has(value));
  });
}

/** The key every member gives string literals, no value twice if such a key exists (the first of the first member's keys). */
function commonDiscriminant(members: readonly ts.TypeNode[], source: ts.SourceFile): string | undefined {
  const given = [...new Set(literalKeys(members[0]!, source))].filter((candidate) => members.every((node) => discriminantValues(node, candidate, source) !== null));
  return given.find((candidate) => disjointDiscriminant(members, candidate, source)) ?? given[0];
}

/** Whether no two members give `key` the same value. */
function disjointDiscriminant(members: readonly ts.TypeNode[], key: string, source: ts.SourceFile): boolean {
  const values = members.flatMap((node) => discriminantValues(node, key, source) ?? []);
  return new Set(values).size === values.length;
}

/**
 * A list type's element, in either spelling: `T[]` or `Array<T>`, and
 * `readonly T[]` or `ReadonlyArray<T>`. Null for any other type.
 */
function listOf(node: ts.TypeNode): { element: ts.TypeNode; readonly: boolean } | null {
  if (ts.isArrayTypeNode(node)) return { element: node.elementType, readonly: false };
  if (ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isArrayTypeNode(node.type)) {
    return { element: node.type.elementType, readonly: true };
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && node.typeArguments?.length === 1) {
    if (node.typeName.text === "Array") return { element: node.typeArguments[0]!, readonly: false };
    if (node.typeName.text === "ReadonlyArray") return { element: node.typeArguments[0]!, readonly: true };
  }
  return null;
}

/** A tuple's elements and whether it is readonly (`readonly [a, b]` or `[a, b]`); null for any other type. */
function tupleOf(node: ts.TypeNode): { elements: readonly ts.TypeNode[]; readonly: boolean } | null {
  const inner = unparenthesized(node);
  if (ts.isTupleTypeNode(inner)) return { elements: inner.elements, readonly: false };
  if (ts.isTypeOperatorNode(inner) && inner.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isTupleTypeNode(inner.type)) {
    return { elements: inner.type.elements, readonly: true };
  }
  return null;
}

/** A readonly tuple's elements (`readonly [a, b]`); null for any other type. */
function readonlyTuple(node: ts.TypeNode): readonly ts.TypeNode[] | null {
  return ts.isTypeOperatorNode(node) && node.operator === ts.SyntaxKind.ReadonlyKeyword && ts.isTupleTypeNode(node.type)
    ? node.type.elements
    : null;
}

/** Whether a declaration file declares or imports `name` itself (so a global or zod's `z` is not meant). */
function declaresName(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) => {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const bound = [clause?.name?.text, ...(clause?.namedBindings
        ? ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements.map((entry) => entry.name.text) : [clause.namedBindings.name.text]
        : [])];
      // zod's own `z` is the one this rule knows.
      return bound.includes(name) && !(name === "z" && /^zod(?:\/|$)/.test((statement.moduleSpecifier as ts.StringLiteral).text));
    }
    if (ts.isImportEqualsDeclaration(statement)) return statement.name.text === name;
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
    return "name" in statement && !!statement.name && ts.isIdentifier(statement.name as ts.Node) && (statement.name as ts.Identifier).text === name;
  });
}

/** The machine module (`packages/shared/src/machine.ts`), as an emitted declaration imports it. */
const MACHINE_MODULE = /^(?:(?:\.\.?\/)+|@scalius\/shared\/)machine$/;

/**
 * A generic this rule knows, by name: TypeScript's `Readonly`, `Partial` and
 * `Record` (unless the file declares its own), zod's schema types
 * (`z.Zod…`, unless the file's `z` is not zod's) and the state machine
 * (`import("./machine").Machine`). Any other generic is held as written: a
 * type argument that grows can remove keys (`Omit<T, K>`).
 */
function knownGeneric(node: ts.TypeNode, source: ts.SourceFile): { name: string; args: readonly ts.TypeNode[] } | null {
  const inner = unparenthesized(node);
  if (ts.isTypeReferenceNode(inner)) {
    const args = inner.typeArguments ?? [];
    if (ts.isQualifiedName(inner.typeName) && ts.isIdentifier(inner.typeName.left) && inner.typeName.left.text === "z") {
      return declaresName(source, "z") ? null : { name: `z.${inner.typeName.right.text}`, args };
    }
    if (ts.isIdentifier(inner.typeName) && ["Readonly", "Partial", "Record"].includes(inner.typeName.text)) {
      return declaresName(source, inner.typeName.text) ? null : { name: inner.typeName.text, args };
    }
    return null;
  }
  if (ts.isImportTypeNode(inner) && !inner.isTypeOf && inner.qualifier && ts.isIdentifier(inner.qualifier)
    && ts.isLiteralTypeNode(inner.argument) && ts.isStringLiteral(inner.argument.literal) && MACHINE_MODULE.test(inner.argument.literal.text)
    && ["Machine", "MachineMove"].includes(inner.qualifier.text)) {
    return { name: `machine.${inner.qualifier.text}`, args: inner.typeArguments ?? [] };
  }
  return null;
}

/** Generics that only hold their arguments: each argument may grow as data. */
const HOLDERS = new Set(["Readonly", "z.ZodOptional", "z.ZodNullable", "z.ZodArray", "z.ZodDefault", "z.ZodReadonly", "machine.MachineMove"]);

/** A zod object's shape: a kept key only grows; a new key is `z.ZodOptional` (an added field is optional). */
function compatibleZodShape(before: ts.TypeNode, after: ts.TypeNode, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (!ts.isTypeLiteralNode(was) || !ts.isTypeLiteralNode(now)) return sameType(before, after, oldSource, newSource);
  const kept = new Set(was.members.map((member) => memberKey(member, oldSource)));
  return was.members.every((member) => now.members.some((next) => memberKey(next, newSource) === memberKey(member, oldSource)
    && compatibleMember(member, next, oldSource, newSource)))
    && now.members.every((next) => kept.has(memberKey(next, newSource))
      || (ts.isPropertySignature(next) && !!next.type && knownGeneric(next.type, newSource)?.name === "z.ZodOptional"));
}

/** A zod enum's values (`{ a: "a"; … }`): every value stays, and the list may gain values (it is open). */
function compatibleZodEnum(before: ts.TypeNode, after: ts.TypeNode, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (!ts.isTypeLiteralNode(was) || !ts.isTypeLiteralNode(now)) return sameType(before, after, oldSource, newSource);
  const kept = new Set(was.members.map((member) => memberKey(member, oldSource)));
  const value = (member: ts.TypeElement) => ts.isPropertySignature(member) && !member.questionToken && !!member.type
    && listLiteralKind(member.type) === "string"
    && ((unparenthesized(member.type) as ts.LiteralTypeNode).literal as ts.StringLiteral).text === propertyName(member);
  return was.members.every((member) => now.members.some((next) => print(next, newSource) === print(member, oldSource)))
    && now.members.every((next) => kept.has(memberKey(next, newSource)) || value(next));
}

/**
 * A zod union's options: each stays in its place and only grows; a
 * discriminated union may gain options, a plain one only when every option is
 * a string literal (an open list of literals).
 */
function compatibleZodOptions(before: ts.TypeNode, after: ts.TypeNode, discriminatedUnion: boolean, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = tupleOf(before);
  const now = tupleOf(after);
  if (!was || !now || was.readonly !== now.readonly || now.elements.length < was.elements.length) return false;
  if (!was.elements.every((element, index) => compatibleType(element, now.elements[index], oldSource, newSource))) return false;
  if (now.elements.length === was.elements.length || discriminatedUnion) return true;
  const literal = (node: ts.TypeNode, source: ts.SourceFile) => {
    const generic = knownGeneric(node, source);
    return generic?.name === "z.ZodLiteral" && generic.args.length === 1 && listLiteralKind(generic.args[0]!) === "string";
  };
  return was.elements.every((element) => literal(element, oldSource)) && now.elements.every((element) => literal(element, newSource));
}

/** A machine's move (`{ from; to; by? }`): it keeps its keys and target; `from` and `by` may gain trailing states and actors. */
function compatibleMove(before: ts.TypeNode, after: ts.TypeNode, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (!ts.isTypeLiteralNode(was) || !ts.isTypeLiteralNode(now) || was.members.length !== now.members.length) return sameType(before, after, oldSource, newSource);
  return was.members.every((member) => now.members.some((next) => {
    if (!ts.isPropertySignature(member) || !ts.isPropertySignature(next) || !member.type || !next.type) return false;
    if (propertyHeader(member, oldSource) !== propertyHeader(next, newSource)) return false;
    if (propertyName(member) !== "from" && propertyName(member) !== "by") return sameType(member.type, next.type, oldSource, newSource);
    const listed = readonlyTuple(member.type);
    const listedNow = readonlyTuple(next.type);
    return !!listed && !!listedNow && listedNow.length >= listed.length && listed.every((element, index) => sameType(element, listedNow[index], oldSource, newSource));
  }));
}

/** A machine's moves: a move only grows (compatibleMove), and new moves join. */
function compatibleMoves(before: ts.TypeNode, after: ts.TypeNode, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (!ts.isTypeLiteralNode(was) || !ts.isTypeLiteralNode(now)) return compatibleType(before, after, oldSource, newSource);
  return was.members.every((member) => now.members.some((next) => memberKey(next, newSource) === memberKey(member, oldSource)
    && ts.isPropertySignature(member) && ts.isPropertySignature(next) && propertyHeader(member, oldSource) === propertyHeader(next, newSource)
    && !!member.type && !!next.type && compatibleMove(member.type, next.type, oldSource, newSource)));
}

/** A known generic (knownGeneric) whose arguments only grew, as each argument's place allows. */
function compatibleGeneric(before: ts.TypeNode, after: ts.TypeNode, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const was = knownGeneric(before, oldSource);
  const now = knownGeneric(after, newSource);
  if (!was || !now || was.name !== now.name || was.args.length !== now.args.length) return false;
  const [first, second] = [was.args[0], was.args[1]];
  const [firstNow, secondNow] = [now.args[0], now.args[1]];
  const rest = (from: number) => was.args.slice(from).every((arg, index) => sameType(arg, now.args[from + index], oldSource, newSource));
  if (HOLDERS.has(was.name)) return compatibleTypeLists(was.args, now.args, oldSource, newSource);
  if (!first || !firstNow) return false;
  switch (was.name) {
    case "Partial": {
      // Every key of a Partial is optional: a record's keys may grow there (an open list of optional keys).
      const record = knownGeneric(first, oldSource);
      const recordNow = knownGeneric(firstNow, newSource);
      if (record?.name === "Record" && recordNow?.name === "Record" && record.args.length === 2 && recordNow.args.length === 2) {
        return compatibleTypeLists(record.args, recordNow.args, oldSource, newSource);
      }
      return compatibleType(first, firstNow, oldSource, newSource);
    }
    // A record's keys are each required: they stay; its values may grow.
    case "Record":
    case "z.ZodRecord":
      return was.args.length === 2 && sameType(first, firstNow, oldSource, newSource) && compatibleType(second, secondNow, oldSource, newSource);
    case "z.ZodObject":
      return compatibleZodShape(first, firstNow, oldSource, newSource) && rest(1);
    case "z.ZodEnum":
      return compatibleZodEnum(first, firstNow, oldSource, newSource) && rest(1);
    case "z.ZodUnion":
    case "z.ZodDiscriminatedUnion":
      return compatibleZodOptions(first, firstNow, was.name === "z.ZodDiscriminatedUnion", oldSource, newSource) && rest(1);
    // A machine may gain states, and its moves only grow (the protocol seal's machine rule).
    case "machine.Machine":
      return was.args.length === 2 && compatibleType(first, firstNow, oldSource, newSource) && !!second && !!secondNow
        && compatibleMoves(second, secondNow, oldSource, newSource);
    default:
      return false;
  }
}

/** A parameter keeps its place, rest and optionality; its type may grow as data (an app passes what it passed). */
function compatibleParameter(before: ts.ParameterDeclaration, after: ts.ParameterDeclaration, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const modifiers = (node: ts.ParameterDeclaration, source: ts.SourceFile) => node.modifiers?.map((modifier) => print(modifier, source)).join(" ") ?? "";
  const isThis = (node: ts.ParameterDeclaration) => ts.isIdentifier(node.name) && node.name.text === "this";
  return modifiers(before, oldSource) === modifiers(after, newSource) && isThis(before) === isThis(after)
    && !!before.dotDotDotToken === !!after.dotDotDotToken && !!before.questionToken === !!after.questionToken
    && (before.type || after.type ? compatibleType(before.type, after.type, oldSource, newSource) : true);
}

/**
 * A function, method, call or construct signature: its type parameters stay
 * as they are, every parameter keeps its place and may grow as data, new
 * parameters are optional and trailing, and its result may grow as data.
 */
function compatibleSignature(before: ts.SignatureDeclarationBase, after: ts.SignatureDeclarationBase, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const typeParameters = (node: ts.SignatureDeclarationBase, source: ts.SourceFile) => (node.typeParameters ?? []).map((parameter) => print(parameter, source)).join(", ");
  if (typeParameters(before, oldSource) !== typeParameters(after, newSource)) return false;
  if (after.parameters.length < before.parameters.length) return false;
  if (!before.parameters.every((parameter, index) => compatibleParameter(parameter, after.parameters[index]!, oldSource, newSource))) return false;
  if (!after.parameters.slice(before.parameters.length).every((parameter) => !!parameter.questionToken || !!parameter.dotDotDotToken)) return false;
  return before.type || after.type ? compatibleType(before.type, after.type, oldSource, newSource) : true;
}

/**
 * The same type, or one that only grows as data (see the header): an object
 * literal gains optional members, and that holds inside a union member, an
 * intersection member (same arity), a list's elements, a known generic's
 * arguments, a function type's parameters and result, and parentheses, at
 * any depth, unless another part of the same intersection already declares
 * the gained key. A removed or narrowed union member, a new required member
 * and a different primitive stay breaks.
 */
function compatibleType(
  before: ts.TypeNode | undefined, after: ts.TypeNode | undefined,
  oldSource: ts.SourceFile, newSource: ts.SourceFile,
): boolean {
  if (!before || !after) return before === after;
  if (sameType(before, after, oldSource, newSource)) return true;
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (ts.isTypeLiteralNode(was) && ts.isTypeLiteralNode(now)) return compatibleMembers(was.members, now.members, oldSource, newSource);
  const wasList = listOf(was);
  const nowList = listOf(now);
  if (wasList && nowList && wasList.readonly === nowList.readonly) return compatibleType(wasList.element, nowList.element, oldSource, newSource);
  if (ts.isUnionTypeNode(was) && ts.isUnionTypeNode(now)) return compatibleUnion(was.types, now.types, oldSource, newSource);
  // A type that becomes a union holding it gained members, nothing else.
  if (!ts.isUnionTypeNode(was) && ts.isUnionTypeNode(now)) return compatibleUnion([was], now.types, oldSource, newSource);
  if (ts.isIntersectionTypeNode(was) && ts.isIntersectionTypeNode(now)) {
    return compatibleTypeLists(was.types, now.types, oldSource, newSource)
      && !gainedKeyCollides(was.types, now.types, newSource);
  }
  if ((ts.isFunctionTypeNode(was) && ts.isFunctionTypeNode(now)) || (ts.isConstructorTypeNode(was) && ts.isConstructorTypeNode(now))) {
    const modifiers = (node: ts.FunctionOrConstructorTypeNode, source: ts.SourceFile) => (ts.isConstructorTypeNode(node) ? node.modifiers?.map((modifier) => print(modifier, source)).join(" ") ?? "" : "");
    return modifiers(was, oldSource) === modifiers(now, newSource) && compatibleSignature(was, now, oldSource, newSource);
  }
  return compatibleGeneric(was, now, oldSource, newSource);
}

/**
 * How a host-made constant grows below its top level, and which host-made
 * maps declared as types grow at all, by path (a constant's or type's
 * declaration file and name, `<file>#<name>`, then keys and tuple places;
 * `*` is any one key). Everything a path here
 * does not name stays as it is below a constant's top level; a type is read
 * this way only when its own name is an entry. An entry added, widened or
 * removed changes what the seal calls growth, so review it as a rule change;
 * a test holds every entry to a part of the committed snapshot it describes
 * (unusedConstantGrowth).
 *
 *   grows     the object or list at the path, and everything inside it, gains
 *             keys and trailing entries (a reader sees more); what it holds
 *             stays (a literal, a kept entry's place).
 *   keys      the object at the path gains keys; each kept key's value grows
 *             as data (a host-made map an app reads by key, never builds).
 *   rises     a number literal at the path only rises (a limit only loosens).
 *   words     a string literal at the path may change: it is words, held by
 *             the protocol seal's wording rule (a `wording` entry).
 *   promotes  `"beta"` may become `"stable"` (the protocol seal refuses the way back).
 */
export interface ConstantGrowth {
  path: readonly string[];
  kind: "grows" | "keys" | "rises" | "words" | "promotes";
  why: string;
}

const KINDS = "packages/shared/src/plugins/providers/kinds.d.ts";
const SCOPES = "packages/shared/src/plugins/scopes.d.ts";
const ERRORS = "packages/shared/src/plugins/app-errors.d.ts";
const STOREFRONT = "packages/shared/src/plugins/storefront-protocol.d.ts";
const PROVIDERS = "packages/shared/src/plugins/providers.d.ts";
const BUYER_EVENTS = "packages/shared/src/plugins/buyer-events.d.ts";
const MANIFEST = "packages/shared/src/plugins/manifest.d.ts";

/** A declaration's root in a path: its declaration file and its name, so an entry binds that one declaration, never a namesake elsewhere. */
const rootOf = (source: ts.SourceFile, name: string) => `${source.fileName}#${name}`;

export const SDK_CONSTANT_GROWTH: readonly ConstantGrowth[] = [
  { path: [`${KINDS}#PROVIDER_OPERATIONS`, "*", "optional"], kind: "grows", why: "A port's optional operations: an app may implement one more, never must. Its required operations are not here: an app implements every one." },
  { path: [`${KINDS}#PROVIDER_PORT_TIERS`, "*"], kind: "promotes", why: "A beta port may become stable; the protocol seal refuses a stable port going back." },
  { path: [`${SCOPES}#PLUGIN_SCOPES`, "*"], kind: "grows", why: "A scope reaches more permissions (a stable operation joins it) or gains a key such as `sensitive`; its staff permission stays." },
  { path: [`${ERRORS}#APP_ERROR_CODES`, "*"], kind: "grows", why: "An error code gains declared details; its status stays." },
  { path: [`${ERRORS}#APP_ERROR_CODES`, "*", "meaning"], kind: "words", why: "A code's meaning is words: the protocol seal holds a rewording to a wording entry." },
  { path: [`${STOREFRONT}#STOREFRONT_COMPONENT_LIMITS`, "*"], kind: "rises", why: "A storefront limit only loosens (promise.md); the protocol seal refuses one that falls." },
  { path: [`${PROVIDERS}#Ports`], kind: "keys", why: "The provider ports' wire schemas by port: a new port. Apps read it by key (ProviderOperationInput); which operations an app implements comes from PROVIDER_OPERATIONS." },
  { path: [`${PROVIDERS}#Ports`, "*"], kind: "keys", why: "A port's wire schemas by operation: a new optional operation's input and output." },
  { path: [`${BUYER_EVENTS}#BuyerEventData`], kind: "keys", why: "Each buyer event's data by its name: a new event. A pixel reads one event's data by its name; each kept event's data grows as data." },
  { path: [`${MANIFEST}#PluginGrantRequest`], kind: "keys", why: "What an app asks a merchant for, one key for each kind of access: a new kind. The store makes it (pluginGrantRequest); an app's test reads it by key. Without this no kind of access could ever be added." },
];

const pathMatches = (pattern: readonly string[], path: readonly string[]) =>
  pattern.length === path.length && pattern.every((segment, index) => segment === "*" || segment === path[index]);

/** Whether the object at `path` takes new keys, its kept values read as data (a `keys` entry names it). */
function keysAt(path: readonly string[]): boolean {
  return SDK_CONSTANT_GROWTH.some((entry) => entry.kind === "keys" && pathMatches(entry.path, path));
}

/** Whether an entry names `path` or a path below it (so it is read as a value there, by its own entry). */
function namedAtOrBelow(path: readonly string[]): boolean {
  return SDK_CONSTANT_GROWTH.some((entry) => entry.path.length >= path.length && pathMatches(entry.path.slice(0, path.length), path));
}

/** Whether a declared type is a host-made map the table reads as a value (its own root is an entry). */
function valueType(root: string): boolean {
  return SDK_CONSTANT_GROWTH.some((entry) => entry.path.length === 1 && entry.path[0] === root);
}

/**
 * The same-file types a constant's value is spelled with (`declare const LIMITS: Limits`, or `{ readonly x: L }`
 * at any depth of its objects, fixed readonly tuples and unions, and on through those types' own bodies): what such
 * a type says is part of the constant's value, so besides growing as data it holds as a value (a literal never
 * widens into a union). A type a constant reaches only through a function, a generic's argument, an array or a
 * tuple with a rest (a list whose element type is an open list of names) is data, never its value.
 */
const constantTypesOf = new WeakMap<ts.SourceFile, Set<string>>();
function constantTypes(source: ts.SourceFile): Set<string> {
  const known = constantTypesOf.get(source);
  if (known) return known;
  const local = new Map<string, ts.Node>();
  for (const statement of source.statements) {
    if ((ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) && !statement.typeParameters) local.set(statement.name.text, statement);
  }
  const held = new Set<string>();
  const walk = (node: ts.Node): void => {
    if (ts.isParenthesizedTypeNode(node)) return walk(node.type);
    if (ts.isTypeLiteralNode(node) || ts.isInterfaceDeclaration(node)) {
      for (const member of node.members) if (ts.isPropertySignature(member) && member.type) walk(member.type);
      return;
    }
    if (ts.isTypeAliasDeclaration(node)) return walk(node.type);
    if (ts.isUnionTypeNode(node)) return node.types.forEach(walk);
    // A readonly tuple of fixed places is a list of values; one with a rest (`[Scope, ...Scope[]]`) or an array is a
    // list whose element type is data (an open list of names), never a value held.
    const tuple = ts.isTypeNode(node) ? readonlyTuple(unparenthesized(node)) : null;
    if (tuple && tuple.every((element) => !ts.isRestTypeNode(element) && !ts.isOptionalTypeNode(element) && !ts.isNamedTupleMember(element))) return tuple.forEach(walk);
    if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName) && !node.typeArguments) {
      const name = node.typeName.text;
      const declared = local.get(name);
      if (declared && !held.has(name)) {
        held.add(name);
        walk(declared);
      }
    }
  };
  for (const statement of source.statements) {
    if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (declaration.type) walk(declaration.type);
  }
  constantTypesOf.set(source, held);
  return held;
}

/** Whether the object or list at `path` may gain keys or entries: at a constant's top level, or inside a `grows` path. */
function growsAt(path: readonly string[]): boolean {
  return path.length === 1 || SDK_CONSTANT_GROWTH.some((entry) => entry.kind === "grows" && entry.path.length <= path.length && pathMatches(entry.path, path.slice(0, entry.path.length)));
}

/** How a literal at `path` may move, as the table says (rises, words, promotes); null: it stays. */
function literalMoves(path: readonly string[], before: ts.TypeNode, after: ts.TypeNode): boolean {
  const kinds = SDK_CONSTANT_GROWTH.filter((entry) => entry.kind !== "grows" && pathMatches(entry.path, path)).map((entry) => entry.kind);
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (!ts.isLiteralTypeNode(was) || !ts.isLiteralTypeNode(now)) return false;
  if (kinds.includes("rises") && ts.isNumericLiteral(was.literal) && ts.isNumericLiteral(now.literal)) return Number(now.literal.text) >= Number(was.literal.text);
  if (kinds.includes("words") && ts.isStringLiteral(was.literal) && ts.isStringLiteral(now.literal)) return true;
  if (kinds.includes("promotes") && ts.isStringLiteral(was.literal) && ts.isStringLiteral(now.literal)) return was.literal.text === "beta" && now.literal.text === "stable";
  return false;
}

/**
 * A constant's declared type (`declare const X: …`), a value the host makes
 * and an app only reads: a readonly tuple keeps every entry in its place (each
 * only grows) and an object type keeps every key (its value only grows); at
 * the top level, or on a path SDK_CONSTANT_GROWTH says grows, a tuple may gain
 * trailing entries and an object new keys. Anything else is read as data
 * (compatibleType): a zod schema, a machine, a function.
 */
function compatibleValue(before: ts.TypeNode, after: ts.TypeNode, path: readonly string[], oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  if (sameType(before, after, oldSource, newSource)) return true;
  if (literalMoves(path, before, after)) return true;
  const oldTuple = readonlyTuple(unparenthesized(before));
  const newTuple = oldTuple ? readonlyTuple(unparenthesized(after)) : null;
  if (oldTuple && newTuple) {
    return newTuple.length >= oldTuple.length && (newTuple.length === oldTuple.length || growsAt(path))
      && oldTuple.every((element, index) => compatibleValue(element, newTuple[index]!, [...path, String(index)], oldSource, newSource));
  }
  const was = unparenthesized(before);
  const now = unparenthesized(after);
  if (ts.isTypeLiteralNode(was) && ts.isTypeLiteralNode(now)) return compatibleValueMembers(was.members, now.members, path, oldSource, newSource);
  // A literal is the value itself (a limit, a status, a required operation's name): it never widens into a union.
  if (isLiteralValue(was)) return false;
  return compatibleType(before, after, oldSource, newSource);
}

/** A literal type, or a union of nothing else (absence aside): a value, not an open list. */
function isLiteralValue(node: ts.TypeNode): boolean {
  const inner = unparenthesized(node);
  if (ts.isUnionTypeNode(inner)) return inner.types.every((member) => isLiteralValue(member) || isAbsence(member));
  return ts.isLiteralTypeNode(inner) || inner.kind === ts.SyntaxKind.TrueKeyword || inner.kind === ts.SyntaxKind.FalseKeyword;
}

/**
 * The members of a value's object (or of a host-made map declared as a type): each kept key keeps its
 * header and its value only grows (as data where a `keys` path holds it, as a value elsewhere); new keys
 * join only where the path grows or takes keys.
 */
function compatibleValueMembers(before: readonly ts.TypeElement[], after: readonly ts.TypeElement[], path: readonly string[], oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const kept = new Set(before.map((member) => memberKey(member, oldSource)));
  const asData = keysAt(path);
  const member = (was: ts.TypeElement, next: ts.TypeElement) => {
    if (ts.isPropertySignature(was) && ts.isPropertySignature(next) && was.type && next.type) {
      const name = propertyName(was) ?? memberKey(was, oldSource);
      if (propertyHeader(was, oldSource) !== propertyHeader(next, newSource)) return false;
      return asData && !namedAtOrBelow([...path, name]) ? compatibleType(was.type, next.type, oldSource, newSource) : compatibleValue(was.type, next.type, [...path, name], oldSource, newSource);
    }
    return compatibleMember(was, next, oldSource, newSource);
  };
  return [...kept].every((key) => keptInOrder(before.filter((each) => memberKey(each, oldSource) === key), after.filter((each) => memberKey(each, newSource) === key), member))
    && (growsAt(path) || asData || after.every((next) => kept.has(memberKey(next, newSource))));
}

/** A class keeps its header (modifiers, name, type parameters, heritage); each member only grows; new members are not abstract. */
function compatibleClass(before: ts.ClassDeclaration, after: ts.ClassDeclaration, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const header = (node: ts.ClassDeclaration, source: ts.SourceFile) => print(
    ts.factory.updateClassDeclaration(node, node.modifiers, node.name, node.typeParameters, node.heritageClauses, []), source,
  );
  if (header(before, oldSource) !== header(after, newSource)) return false;
  const key = (member: ts.ClassElement, source: ts.SourceFile) => (ts.isConstructorDeclaration(member) ? "constructor" : member.name ? print(member.name, source) : print(member, source));
  const modifiers = (member: ts.ClassElement, source: ts.SourceFile) => (ts.canHaveModifiers(member) ? ts.getModifiers(member)?.map((modifier) => print(modifier, source)).join(" ") ?? "" : "");
  const same = (member: ts.ClassElement, next: ts.ClassElement) => {
    if (print(member, oldSource) === print(next, newSource)) return true;
    if (modifiers(member, oldSource) !== modifiers(next, newSource) || key(member, oldSource) !== key(next, newSource)) return false;
    if (ts.isPropertyDeclaration(member) && ts.isPropertyDeclaration(next)) {
      return !!member.questionToken === !!next.questionToken && compatibleType(member.type, next.type, oldSource, newSource);
    }
    if ((ts.isMethodDeclaration(member) && ts.isMethodDeclaration(next)) || (ts.isConstructorDeclaration(member) && ts.isConstructorDeclaration(next))) {
      return !!member.questionToken === !!next.questionToken && compatibleSignature(member, next, oldSource, newSource);
    }
    return false;
  };
  const kept = new Set(before.members.map((member) => key(member, oldSource)));
  return [...kept].every((name) => keptInOrder(before.members.filter((member) => key(member, oldSource) === name), after.members.filter((member) => key(member, newSource) === name), same))
    && after.members.every((next) => kept.has(key(next, newSource)) || !modifiers(next, newSource).split(" ").includes("abstract"));
}

function compatibleDeclaration(before: Declaration, after: Declaration, oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  if (before.text === after.text) return true;
  const oldNode = before.node;
  const newNode = after.node;
  if (ts.isTypeAliasDeclaration(oldNode) && ts.isTypeAliasDeclaration(newNode)) {
    const header = (node: ts.TypeAliasDeclaration, source: ts.SourceFile) => print(
      ts.factory.updateTypeAliasDeclaration(node, node.modifiers, node.name, node.typeParameters, ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword)), source,
    );
    if (header(oldNode, oldSource) !== header(newNode, newSource)) return false;
    const root = rootOf(oldSource, oldNode.name.text);
    if (valueType(root) && !oldNode.typeParameters) return compatibleValue(oldNode.type, newNode.type, [root], oldSource, newSource);
    return compatibleType(oldNode.type, newNode.type, oldSource, newSource)
      && (!!oldNode.typeParameters || !constantTypes(oldSource).has(oldNode.name.text) || compatibleValue(oldNode.type, newNode.type, [root], oldSource, newSource));
  }
  // A constant keeps its modifiers and name; its declared type grows as a value.
  if (ts.isVariableDeclaration(oldNode) && ts.isVariableDeclaration(newNode) && oldNode.type && newNode.type && !oldNode.initializer && !newNode.initializer) {
    const prefix = (declaration: Declaration, node: ts.VariableDeclaration, source: ts.SourceFile) =>
      declaration.text.slice(0, declaration.text.length - print(node, source).length) + print(node.name, source);
    return prefix(before, oldNode, oldSource) === prefix(after, newNode, newSource)
      && compatibleValue(oldNode.type, newNode.type, [rootOf(oldSource, print(oldNode.name, oldSource))], oldSource, newSource);
  }
  // A function keeps its modifiers and name; its signature only grows (compatibleSignature).
  if (ts.isFunctionDeclaration(oldNode) && ts.isFunctionDeclaration(newNode) && oldNode.type && newNode.type) {
    const header = (node: ts.FunctionDeclaration, source: ts.SourceFile) => print(
      ts.factory.updateFunctionDeclaration(node, node.modifiers, node.asteriskToken, node.name, undefined, [], undefined, node.body), source,
    );
    return header(oldNode, oldSource) === header(newNode, newSource)
      && compatibleSignature(oldNode, newNode, oldSource, newSource);
  }
  if (ts.isClassDeclaration(oldNode) && ts.isClassDeclaration(newNode)) return compatibleClass(oldNode, newNode, oldSource, newSource);
  return false;
}

const interfaceHeader = (node: ts.InterfaceDeclaration, source: ts.SourceFile) => print(
  ts.factory.updateInterfaceDeclaration(node, node.modifiers, node.name, node.typeParameters, node.heritageClauses, []), source,
);

/**
 * One name's declarations kept: an interface is all its declarations merged
 * (a second `interface X { … }` adds to X, so it is judged as X gaining
 * members, and no declaration may bring a header the old ones lacked); a
 * function's overloads keep their order; anything else each old declaration
 * kept by one new one.
 */
function keptDeclarations(previous: readonly Declaration[], candidates: readonly Declaration[], oldSource: ts.SourceFile, newSource: ts.SourceFile): boolean {
  const interfaces = (list: readonly Declaration[]) => list.every((declaration) => ts.isInterfaceDeclaration(declaration.node));
  if (interfaces(previous) && interfaces(candidates)) {
    const was = previous.map((declaration) => declaration.node as ts.InterfaceDeclaration);
    const now = candidates.map((declaration) => declaration.node as ts.InterfaceDeclaration);
    const headers = new Set(was.map((node) => interfaceHeader(node, oldSource)));
    if (!now.every((node) => headers.has(interfaceHeader(node, newSource)))) return false;
    const before = was.flatMap((node) => [...node.members]);
    const after = now.flatMap((node) => [...node.members]);
    const name = was[0]!.name.text;
    const root = rootOf(oldSource, name);
    if (valueType(root) && !was[0]!.typeParameters) return compatibleValueMembers(before, after, [root], oldSource, newSource);
    return compatibleMembers(before, after, oldSource, newSource)
      && (!!was[0]!.typeParameters || !constantTypes(oldSource).has(name) || compatibleValueMembers(before, after, [root], oldSource, newSource));
  }
  const functions = (list: readonly Declaration[]) => list.every((declaration) => ts.isFunctionDeclaration(declaration.node));
  if (functions(previous) && functions(candidates)) {
    return keptInOrder(previous.map((declaration) => declaration.node), candidates.map((declaration) => declaration.node),
      (was, now) => compatibleDeclaration(previous.find((declaration) => declaration.node === was)!, candidates.find((declaration) => declaration.node === now)!, oldSource, newSource));
  }
  return previous.every((declaration) => candidates.some((candidate) => compatibleDeclaration(declaration, candidate, oldSource, newSource)));
}

/** Conservative structural compatibility of the emitted public SDK surface. */
export function sdkBreakingChanges(before: string, after: string): string[] {
  const was = parseSnapshot(before);
  const now = parseSnapshot(after);
  const problems: string[] = [];
  retainedExports(was.exports, now.exports, "sdk", problems);
  for (const [file, oldSource] of was.files) {
    const newSource = now.files.get(file);
    if (!newSource) {
      problems.push(`sdk.${file}: the declaration file was removed.`);
      continue;
    }
    const current = declarations(newSource);
    for (const [name, previous] of declarations(oldSource)) {
      const candidates = current.get(name);
      if (!candidates) problems.push(`sdk.${file}#${name}: the declaration was removed.`);
      else if (!keptDeclarations(previous, candidates, oldSource, newSource)) {
        problems.push(`sdk.${file}#${name}: an existing signature changed or gained a required member.`);
      }
    }
  }
  return problems;
}

/**
 * The SDK_CONSTANT_GROWTH entries a snapshot gives nothing to describe: a
 * `grows` path that reaches no object or tuple, a `rises` path no number
 * literal, a `words` or `promotes` path no string literal. Empty for the
 * committed snapshot (abi-sdk-compat.test.ts), so no entry is a typo or a
 * leftover.
 */
export function unusedConstantGrowth(snapshot: string): string[] {
  const { files } = parseSnapshot(snapshot);
  const membersReached = (members: readonly ts.TypeElement[], path: readonly string[], kind: ConstantGrowth["kind"]): boolean => {
    if (path.length === 0) return kind === "grows" || kind === "keys";
    const [segment, ...rest] = path;
    return members.some((member) => ts.isPropertySignature(member) && !!member.type && (segment === "*" || segment === propertyName(member)) && reached(member.type, rest, kind));
  };
  const reached = (node: ts.TypeNode, path: readonly string[], kind: ConstantGrowth["kind"]): boolean => {
    const inner = unparenthesized(node);
    if (path.length === 0) {
      if (kind === "grows") return ts.isTypeLiteralNode(inner) || readonlyTuple(inner) !== null;
      if (kind === "keys") return ts.isTypeLiteralNode(inner);
      if (!ts.isLiteralTypeNode(inner)) return false;
      return kind === "rises" ? ts.isNumericLiteral(inner.literal) : ts.isStringLiteral(inner.literal);
    }
    const [segment, ...rest] = path;
    const tuple = readonlyTuple(inner);
    if (tuple) return tuple.some((element, index) => (segment === "*" || segment === String(index)) && reached(element, rest, kind));
    return ts.isTypeLiteralNode(inner) && membersReached(inner.members, path, kind);
  };
  const describes = (statement: ts.Statement, entry: ConstantGrowth): boolean => {
    const [root, ...rest] = entry.path;
    const name = root!.slice(root!.indexOf("#") + 1);
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === name && !!declaration.type && reached(declaration.type, rest, entry.kind));
    }
    if (ts.isTypeAliasDeclaration(statement)) return statement.name.text === name && reached(statement.type, rest, entry.kind);
    if (ts.isInterfaceDeclaration(statement)) return statement.name.text === name && membersReached(statement.members, rest, entry.kind);
    return false;
  };
  return SDK_CONSTANT_GROWTH.filter((entry) => ![...files.values()].some((source) => entry.path[0]!.startsWith(`${source.fileName}#`) && source.statements.some((statement) => describes(statement, entry))))
    .map((entry) => `SDK_CONSTANT_GROWTH ${entry.path.join(".")} (${entry.kind}) describes nothing in the SDK snapshot.`);
}

/** Always validate before a writer that may accept snapshot updates is invoked. */
export async function sealSdkSnapshot(
  before: string, after: string, writeSnapshot: (text: string) => Promise<unknown>,
  assertCompatible: (problems: string[]) => void | Promise<void>,
): Promise<void> {
  await assertCompatible(sdkBreakingChanges(before, after));
  await writeSnapshot(after);
}
