/** Offline summaries and runnable examples for selected ECMAScript standard-library symbols. */

const references = {
  Promise: {
    path: 'Promise',
    example: 'async function main() {\n  const value = await Promise.resolve(42);\n  console.log(value); // 42\n}\nmain().catch(console.error);',
  },
  'PromiseConstructor.all': {
    path: 'Promise/all',
    example: 'const tasks = [Promise.resolve(1), Promise.resolve(2)];\nPromise.all(tasks).then(console.log).catch(console.error);\n// [1, 2]',
  },
  'PromiseConstructor.allSettled': {
    path: 'Promise/allSettled',
    example: 'const tasks = [Promise.resolve(1), Promise.reject("offline")];\nPromise.allSettled(tasks).then(results => {\n  console.log(results.map(result => result.status));\n});\n// ["fulfilled", "rejected"]',
  },
  'Promise.then': {
    path: 'Promise/then',
    example: 'Promise.resolve(2)\n  .then(value => value * 3)\n  .then(console.log); // 6',
  },
  'Promise.catch': {
    path: 'Promise/catch',
    example: 'Promise.reject(new Error("offline"))\n  .catch(() => "cached value")\n  .then(console.log); // cached value',
  },
  Array: {
    path: 'Array',
    example: 'const numbers = [1, 2, 3];\nconsole.log(numbers.map(value => value * 2)); // [2, 4, 6]',
  },
  Map: {
    path: 'Map',
    example: 'const scores = new Map([["Ada", 42]]);\nscores.set("Lin", 38);\nconsole.log(scores.get("Ada")); // 42',
  },
  Set: {
    path: 'Set',
    example: 'const unique = new Set([1, 1, 2]);\nconsole.log([...unique]); // [1, 2]',
  },
  JSON: {
    path: 'JSON',
    example: 'const text = JSON.stringify({ count: 2 });\nconsole.log(JSON.parse(text).count); // 2',
  },
};

/** Resolve bundled usage and the matching MDN reference by compiler-confirmed name.
 * @param name - Standard-library name reported by the TypeScript compiler.
 * @param t - Workbench locale lookup.
 * @returns Localized reference and example, when available.
 */
export function javascriptReference(name, t) {
  if (!Object.hasOwn(references, name)) return null;
  const { path, example } = references[name];
  const locale = t('files.hoverMdnLocale');
  return {
    summary: t('files.hoverBuiltin.' + name),
    example,
    href: 'https://developer.mozilla.org/' + locale + '/docs/Web/JavaScript/Reference/Global_Objects/' + path,
    label: t('files.hoverMdn'),
  };
}
