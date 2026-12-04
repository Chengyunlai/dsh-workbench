/** Extract source-ordered calls from TypeScript and JavaScript without executing project code. */
import { createHash } from 'node:crypto';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const MAX_CALLS = 600;

function callExpression(node) {
  return ts.isCallExpression(node) || ts.isNewExpression(node);
}

function callable(node) {
  return ts.isFunctionLike(node) && node.body !== undefined;
}

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node))) node = node.expression;
  return node;
}

function symbolOf(node, checker) {
  const symbol = checker.getSymbolAtLocation(node);
  return symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
}

function returnedExpressions(fn) {
  if (!ts.isBlock(fn.body)) return [fn.body];
  const expressions = [];
  const visit = node => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node)) expressions.push(node.expression);
    else ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return expressions;
}

function callableValue(expression, checker, active = new Set()) {
  const value = unwrap(expression);
  if (!value || active.has(value)) return null;
  if (callable(value)) return value;
  active.add(value);
  let result = null;
  if (ts.isCallExpression(value)) {
    const signature = checker.getResolvedSignature(value)?.getDeclaration();
    const factory = signature && callable(signature) ? signature : callableValue(value.expression, checker, active);
    if (factory) {
      const choices = returnedExpressions(factory).map(expression => callableValue(expression, checker, active));
      if (choices.every(choice => choice === choices[0])) result = choices[0] ?? null;
    }
  } else {
    const declaration = symbolOf(nameAt(value), checker)?.valueDeclaration;
    if (declaration && callable(declaration)) result = declaration;
    else if (declaration && (ts.isPropertyAssignment(declaration)
      || ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const))) {
      result = callableValue(declaration.initializer, checker, active);
    }
  }
  active.delete(value);
  return result;
}

function declarationFor(call, checker) {
  const declaration = checker.getResolvedSignature(call)?.getDeclaration();
  if (!declaration || callable(declaration) || !declaration.name) return declaration;
  return symbolOf(declaration.name, checker)?.declarations?.find(callable) ?? declaration;
}

function frozenTable(expression, checker, program) {
  const binding = symbolOf(unwrap(expression), checker)?.valueDeclaration;
  if (!binding || !ts.isVariableDeclaration(binding) || !(binding.parent.flags & ts.NodeFlags.Const)) return null;
  const initializer = unwrap(binding.initializer);
  if (!initializer || !ts.isCallExpression(initializer) || initializer.arguments.length !== 1) return null;
  const method = initializer.expression;
  if (!ts.isPropertyAccessExpression(method) || method.name.text !== 'freeze'
    || !symbolOf(method.name, checker)?.declarations?.some(node => program.isSourceFileDefaultLibrary(node.getSourceFile()))) return null;
  const object = unwrap(initializer.arguments[0]);
  if (!object || !ts.isObjectLiteralExpression(object)
    || !object.properties.every(property => (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property) || ts.isMethodDeclaration(property))
      && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name) || ts.isNumericLiteral(property.name)))) return null;
  return object;
}

function registryCandidates(call, checker, program) {
  const access = unwrap(call.expression);
  if (!ts.isElementAccessExpression(access) || !access.argumentExpression) return [];
  const table = frozenTable(access.expression, checker, program);
  if (!table) return [];
  const type = checker.getTypeAtLocation(access.argumentExpression);
  const alternatives = type.isUnion() ? type.types : [type];
  if (!alternatives.every(candidate => candidate.isLiteral())) return [];
  const keys = new Set(alternatives.map(key => String(key.value)));
  const branches = [];
  for (const key of keys) {
    const property = table.properties.findLast(field => field.name.text === key);
    if (!property) return [];
    const value = ts.isPropertyAssignment(property) ? unwrap(property.initializer) : property;
    const symbol = ts.isShorthandPropertyAssignment(value) ? checker.getShorthandAssignmentValueSymbol(value) : symbolOf(value, checker);
    const named = symbol && (symbol.flags & ts.SymbolFlags.Alias) ? checker.getAliasedSymbol(symbol) : symbol;
    const declaration = callable(value) ? value : named?.declarations?.find(callable)
      ?? checker.getTypeAtLocation(value).getCallSignatures().map(signature => signature.getDeclaration()).find(node => node && callable(node));
    if (!declaration) return [];
    branches.push({ declaration, branch: key });
  }
  return branches;
}

function nameAt(expression) {
  const value = unwrap(expression);
  return ts.isPropertyAccessExpression(value) ? value.name : value;
}

function callableAt(source, offset, checker) {
  for (let node = ts.getTokenAtPosition(source, offset); node; node = node.parent) {
    if (callable(node)) return node;
    if (ts.isShorthandPropertyAssignment(node)) {
      const declaration = checker.getShorthandAssignmentValueSymbol(node)?.declarations?.find(callable);
      if (declaration) return declaration;
    }
    if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && offset < node.name.end) {
      const value = unwrap(node.initializer);
      if (value && callable(value)) return value;
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && offset < node.left.end) {
      const value = unwrap(node.right);
      if (callable(value)) return value;
    }
  }
  return null;
}

function packageOf(fileName) {
  const parts = fileName.replaceAll('\\', '/').split('/');
  const index = parts.lastIndexOf('node_modules') + 1;
  return index > 0 && parts[index] ? parts[index].startsWith('@') ? parts.slice(index, index + 2).join('/') : parts[index] : null;
}

function externalParticipant(node, declaration, source, program) {
  const file = declaration?.getSourceFile();
  const dependency = file && packageOf(file.fileName);
  const target = unwrap(node.expression);
  if (file && program.isSourceFileDefaultLibrary(file)) {
    const owner = declaration.parent?.name;
    return owner?.getText(file).replace(/Constructor$/, '') ??
      (ts.isPropertyAccessExpression(target) ? target.expression : target).getText(source).slice(0, 120);
  }
  if (dependency && dependency !== '@types/node') return dependency;
  if (dependency === '@types/node') {
    const module = file.fileName.replaceAll('\\', '/').split('/@types/node/').at(-1).replace(/\.d\.[cm]?ts$/, '').replace(/\/index$/, '');
    return 'node:' + module;
  }
  return target.getText(source).replace(/\s+/g, ' ').slice(0, 120);
}

function nameOf(declaration, source) {
  const name = declaration.name ?? declaration.parent?.name;
  return ts.isConstructorDeclaration(declaration) ? 'constructor'
    : name?.getText(source).slice(0, 120) || '<anonymous>';
}

function enclosingCall(source, position) {
  for (let node = ts.getTokenAtPosition(source, position); node; node = node.parent) {
    if (callExpression(node) && position < node.expression.end) return { call: node };
    if (callable(node)) return { declaration: node };
  }
  return {};
}

function collectsCondition(node, child) {
  if (ts.isIfStatement(node)) return child !== node.expression;
  if (ts.isConditionalExpression(node)) return child !== node.condition;
  if (ts.isBinaryExpression(node)) return child === node.right && [
    ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
  ].includes(node.operatorToken.kind);
  if (callExpression(node) && Boolean(node.flags & ts.NodeFlags.OptionalChain)) return child !== node.expression;
  return ts.isWhileStatement(node) && child === node.statement
    || (ts.isForOfStatement(node) || ts.isForInStatement(node)) && child !== node.expression
    || ts.isCaseClause(node) || ts.isDefaultClause(node) || ts.isCatchClause(node);
}

function callsIn(declaration) {
  const calls = [];
  const visit = (node, guarded, awaited) => {
    if (node !== declaration && (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isTypeNode(node))) return;
    if (ts.isForStatement(node)) {
      if (node.initializer) visit(node.initializer, guarded, false);
      if (node.condition) visit(node.condition, guarded, false);
      visit(node.statement, guarded || Boolean(node.condition), false);
      if (node.incrementor) visit(node.incrementor, guarded || Boolean(node.condition), false);
      return;
    }
    ts.forEachChild(node, child => visit(child, guarded || collectsCondition(node, child),
      ts.isAwaitExpression(node) || awaited && ts.isParenthesizedExpression(node)));
    if (callExpression(node)) calls.push({ node, guarded: guarded || Boolean(node.flags & ts.NodeFlags.OptionalChain), awaited });
  };
  visit(declaration, false, false);
  return calls;
}

function packagedImplementation(declaration, runtime) {
  const file = declaration.getSourceFile();
  const stem = file.fileName.replace(/\.d\.[cm]?ts$/, '');
  const name = declaration.name?.getText(file);
  if (!name || stem === file.fileName) return null;
  for (const extension of ['.js', '.mjs', '.cjs', '.ts', '.mts', '.cts']) {
    const source = runtime.program.getSourceFile(stem + extension);
    if (!source) continue;
    const matches = [];
    const visit = node => {
      if (node.name && (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === name) {
        if (callable(node)) matches.push(node);
        else if (ts.isPropertyAssignment(node) || ts.isVariableDeclaration(node)) {
          const value = unwrap(node.initializer);
          if (value && callable(value)) matches.push(value);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function discoverTargets(call, project, runtimeProject) {
  const { program, service } = project, checker = program.getTypeChecker();
  const registry = registryCandidates(call, checker, program);
  if (registry.length) return registry.map(candidate => ({ ...candidate, project }));
  const declaration = declarationFor(call, checker);
  const value = declaration && callable(declaration) ? declaration : callableValue(call.expression, checker);
  if (value) return [{ declaration: value, project }];

  const source = call.getSourceFile(), offset = nameAt(call.expression).getStart(source);
  const dependency = declaration && packageOf(declaration.getSourceFile().fileName);
  if (dependency && dependency !== '@types/node' && !program.isSourceFileDefaultLibrary(declaration.getSourceFile()) && project !== runtimeProject.current) {
    const runtime = runtimeProject.get();
    const candidate = runtime?.program.getSourceFile(source.fileName);
    if (candidate) {
      for (const definition of runtime.service.getDefinitionAtPosition(source.fileName, offset) ?? []) {
        const file = runtime.program.getSourceFile(definition.fileName);
        if (!file || file.isDeclarationFile) continue;
        const implementation = callableAt(file, definition.textSpan.start, runtime.program.getTypeChecker());
        if (implementation) return [{ declaration: implementation, project: runtime }];
      }
      const implementation = packagedImplementation(declaration, runtime);
      if (implementation) return [{ declaration: implementation, project: runtime }];
    }
  }
  if (declaration && (ts.isMethodSignature(declaration) || ts.isPropertySignature(declaration)) && !dependency && !program.isSourceFileDefaultLibrary(declaration.getSourceFile())) {
    const candidates = new Set();
    for (const item of service.getImplementationAtPosition(source.fileName, offset) ?? []) {
      const file = program.getSourceFile(item.fileName);
      const path = file?.fileName.replaceAll('\\', '/');
      if (!file || file.isDeclarationFile || /(?:^|\/)(?:tests?|examples?|__mocks__|__fixtures__)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) continue;
      const implementation = callableAt(file, item.textSpan.start, checker);
      if (implementation) candidates.add(implementation);
    }
    if (candidates.size) return [...candidates].map(declaration => ({ declaration, project, branch: nameOf(declaration, declaration.getSourceFile()) }));
  }
  return [{ declaration, project }];
}

/** Build source-ordered calls through available workspace and installed implementations.
 * @param project - Compiler program and language service for the current source.
 * @param source - Versioned entry source from the program.
 * @param position - UTF-16 offset in the entry source.
 * @param root - Canonical local workspace directory.
 * @param loadRuntime - Lazily create a compiler program that resolves package JavaScript instead of declaration files.
 * @returns Entry, steps, and a truncation flag, or null when no workspace entry is available.
 */
export function buildTypeScriptCallSequence(project, source, position, root, loadRuntime) {
  const sources = new Map(), calls = new Map();
  const runtimeProject = { current: null, get() { return this.current ??= loadRuntime(); } };
  const positionIn = (file, offset) => {
    if (!sources.has(file)) {
      const path = relative(root, file.fileName);
      const segments = path.split(sep);
      const dependency = packageOf(file.fileName);
      const inWorkspace = path && !isAbsolute(path) && segments[0] !== '..'
        && !segments.some(part => part === 'node_modules' || part === '.git');
      const info = inWorkspace ? { path: segments.join('/') }
        : dependency && !file.isDeclarationFile ? { path: dependency + '/' + basename(file.fileName),
          libraryUri: pathToFileURL(file.fileName).href } : null;
      sources.set(file, info && { ...info, version: createHash('sha256').update(file.text).digest('hex') });
    }
    const fileRef = sources.get(file);
    return fileRef && { ...fileRef, ...file.getLineAndCharacterOfPosition(offset) };
  };
  const locationOf = declaration => {
    const file = declaration.getSourceFile();
    const location = positionIn(file, (declaration.name ?? declaration).getStart(file));
    const owner = ts.isClassLike(declaration.parent) ? declaration.parent.name?.getText(file).slice(0, 120) : undefined;
    return location ? { ...location, name: nameOf(declaration, file), ...(owner ? { owner } : {}) } : null;
  };
  const seed = enclosingCall(source, position);
  const targets = seed.call ? discoverTargets(seed.call, project, runtimeProject) : [];
  const direct = targets.length === 1 && !targets[0].branch && targets[0].declaration && callable(targets[0].declaration) ? targets[0] : null;
  const declaration = seed.declaration ?? direct?.declaration;
  const entry = declaration ? locationOf(declaration) : seed.call ? {
    ...positionIn(source, seed.call.expression.getStart(source)), name: seed.call.expression.getText(source).slice(0, 120),
  } : null;
  if (!entry) return null;
  let invocation;
  if (declaration) {
    const asynchronous = Boolean(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Async);
    const kind = declaration.asteriskToken ? 'iterator' : asynchronous ? 'async' : 'sync';
    const site = seed.call ? positionIn(source, seed.call.expression.getStart(source)) : null;
    let caller = seed.call?.parent;
    while (caller && !callable(caller)) caller = caller.parent;
    invocation = { kind, ...(site ? { site } : {}), ...(caller ? { caller: locationOf(caller) } : {}) };
  }

  const steps = [], active = new Set();
  let limited = false;
  const expand = (owner, from, depth, current) => {
    const identity = owner.getSourceFile().fileName + ':' + owner.pos;
    active.add(identity);
    if (!calls.has(owner)) calls.set(owner, callsIn(owner));
    for (const call of calls.get(owner)) {
      if (steps.length >= MAX_CALLS) { limited = true; break; }
      addCall(call, from, depth, discoverTargets(call.node, current, runtimeProject));
    }
    active.delete(identity);
  };
  const addCall = ({ node, guarded, awaited }, from, depth, candidates) => {
    const file = node.getSourceFile();
    const site = positionIn(file, node.expression.getStart(file));
    const label = node.expression.getText(file).replace(/\s+/g, ' ').slice(0, 120);
    for (const { declaration: callee, project, branch } of candidates) {
      if (steps.length >= MAX_CALLS) { limited = true; break; }
      const to = callee ? locationOf(callee) : null;
      const identity = callee && callee.getSourceFile().fileName + ':' + callee.pos;
      const status = !callee ? 'unresolved' : !to ? 'external' : !callable(callee) ? 'declaration'
        : active.has(identity) ? 'recursive' : 'resolved';
      const asynchronous = Boolean(callee && (ts.getCombinedModifierFlags(callee) & ts.ModifierFlags.Async));
      steps.push({ from, to, site, label, depth, guarded, awaited, asynchronous, status,
        ...(!to ? { participant: externalParticipant(node, callee, file, project.program) } : {}), ...(branch ? { branch } : {}) });
      if (status === 'resolved') expand(callee, to, depth + 1, project);
    }
  };
  if (declaration) expand(declaration, entry, 1, direct?.project ?? project);
  else addCall({ node: seed.call, guarded: false, awaited: false }, entry, 1, targets);
  return { entry, steps, limited, ...(invocation ? { invocation } : {}) };
}
