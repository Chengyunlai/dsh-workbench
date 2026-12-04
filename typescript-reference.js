/** Offline usage examples for TypeScript syntax, with links to the official handbook. */

const keywords = {
  interface: ['2/everyday-types.html#interfaces', 'interface User {\n  id: string;\n}\nconst user: User = { id: "u1" };'],
  type: ['2/everyday-types.html#type-aliases', 'type Status = "loading" | "ready";\nconst status: Status = "ready";'],
  typeOnly: ['modules/reference.html#type-only-imports-and-exports', 'import type { User } from "./models.js";\nexport type { User };'],
  keyof: ['2/keyof-types.html', 'type User = { id: string; active: boolean };\ntype UserKey = keyof User; // "id" | "active"'],
  typeof: ['2/typeof-types.html', 'const defaults = { retries: 3 };\ntype Options = typeof defaults; // { retries: number }'],
  extends: ['2/generics.html#generic-constraints', 'function first<T extends { id: string }>(item: T) {\n  return item.id;\n}'],
  infer: ['2/conditional-types.html#inferring-within-conditional-types', 'type Item<T> = T extends readonly (infer Element)[]\n  ? Element\n  : never;\ntype Name = Item<string[]>; // string'],
  implements: ['2/classes.html#implements-clauses', 'interface Named { name: string }\nclass User implements Named {\n  name = "Ada";\n}'],
  readonly: ['2/objects.html#readonly-properties', 'type User = { readonly id: string };\nconst user: User = { id: "u1" };\n// user.id = "u2"; // Type error'],
  as: ['2/everyday-types.html#type-assertions', 'const value: unknown = "hello";\nconst text = value as string;\nconsole.log(text.toUpperCase());'],
  satisfies: ['release-notes/typescript-4-9.html#the-satisfies-operator', 'type Color = "red" | "green";\nconst palette = {\n  red: "#f00", green: "#0f0",\n} satisfies Record<Color, string>;'],
  unknown: ['2/functions.html#unknown', 'function describe(value: unknown) {\n  return typeof value === "string" ? value.trim() : "";\n}'],
  never: ['2/narrowing.html#the-never-type', 'function fail(message: string): never {\n  throw new Error(message);\n}'],
  any: ['2/everyday-types.html#any', 'declare function readLegacyValue(): any;\nconst result = readLegacyValue();\nconst safe: unknown = result;'],
  void: ['2/functions.html#void', 'function log(message: string): void {\n  console.log(message);\n}'],
  string: ['2/everyday-types.html#the-primitives-string-number-and-boolean', 'const title: string = "Workbench";'],
  number: ['2/everyday-types.html#the-primitives-string-number-and-boolean', 'const price: number = 19.99;'],
  boolean: ['2/everyday-types.html#the-primitives-string-number-and-boolean', 'const ready: boolean = true;'],
  enum: ['enums.html', 'enum Status { Pending, Ready }\nconst status = Status.Ready;'],
  declare: ['declaration-files/by-example.html#global-variables', 'declare const APP_VERSION: string;\nconsole.log(APP_VERSION);'],
  abstract: ['2/classes.html#abstract-classes-and-members', 'abstract class Shape {\n  abstract area(): number;\n}\nclass Square extends Shape {\n  area() { return 4; }\n}'],
  public: ['2/classes.html#public', 'class User {\n  public name = "Ada";\n}\nconsole.log(new User().name);'],
  protected: ['2/classes.html#protected', 'class Base { protected count = 0; }\nclass Counter extends Base {\n  next() { return ++this.count; }\n}'],
  private: ['2/classes.html#private', 'class Counter {\n  private count = 0;\n  next() { return ++this.count; }\n}'],
};

const primitiveNames = new Set(['any', 'unknown', 'never', 'string', 'number', 'boolean']);
const typeOnlyDeclarations = new Set(['ImportDeclaration', 'ImportGroup', 'ExportDeclaration']);

/** Look up a TypeScript keyword at a parsed token, preserving ordinary identifiers.
 * @param node - The CodeMirror syntax node at the pointer.
 * @param read - Reads the given node's source text.
 * @param t - Workbench locale lookup.
 * @returns Localized, offline hover content for a supported keyword.
 */
export function typescriptKeywordReference(node, read, t) {
  let name = node.name;
  const parent = node.parent?.name;
  if (name === 'as' && parent !== 'BinaryExpression') return null;
  if (name === 'typeof' && parent !== 'TypeofType') return null;
  if (name === 'void' && parent !== 'VoidType') return null;
  if (name === 'type' && typeOnlyDeclarations.has(parent)) name = 'typeOnly';
  if (name === 'TypeName') {
    if (node.prevSibling?.name === '.') return null;
    name = read(node);
    if (!primitiveNames.has(name)) return null;
  }
  if (name === 'Privacy') name = read(node);
  if (!Object.hasOwn(keywords, name)) return null;
  const [path, example] = keywords[name];
  return {
    signature: read(node),
    reference: {
      summary: t('files.hoverKeyword.' + name),
      example,
      href: 'https://www.typescriptlang.org/docs/handbook/' + path,
      label: t('files.hoverHandbook'),
    },
  };
}
