/** Build TypeScript class relationships from explicit declarations and checked object construction. */
import ts from 'typescript';

function position(source, node) {
  const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
  return { line, character };
}

function membersOf(source, members) {
  const fields = [], methods = [], abstractMethods = [];
  for (const member of members ?? []) {
    if (!member.name) continue;
    const name = member.name.getText(source), at = position(source, member.name);
    if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member)) {
      methods.push({ name, ...at, parameters: member.parameters.map(parameter => parameter.getText(source)).join(', ').slice(0, 240),
        ...(member.type ? { returns: member.type.getText(source).slice(0, 200) } : {}) });
      if (member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AbstractKeyword)) abstractMethods.push(name);
    } else if (ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) {
      fields.push({ name, annotation: member.type?.getText(source).slice(0, 200) ?? '', ...at });
    }
  }
  return { fields, methods, abstractMethods };
}

function unwrap(expression) {
  while (expression && (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)
    || ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression))) expression = expression.expression;
  return expression;
}

function implementationEvidence(expression, context, visited = new Set()) {
  const { checker, program, owner, contract } = context;
  const value = unwrap(expression);
  if (!value) return null;
  if (ts.isObjectLiteralExpression(value)) return checker.isTypeAssignableTo(checker.getTypeAtLocation(value), contract)
    ? { objects: new Set([value]), locals: new Set() } : null;
  if (ts.isConditionalExpression(value)) {
    const yes = implementationEvidence(value.whenTrue, context, new Set(visited));
    const no = yes && implementationEvidence(value.whenFalse, context, visited);
    return no && { objects: new Set([...yes.objects, ...no.objects]), locals: new Set([...yes.locals, ...no.locals]) };
  }
  if (ts.isIdentifier(value)) {
    const declaration = checker.getSymbolAtLocation(value)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && (declaration.parent.flags & ts.NodeFlags.Const)
      && declaration.getSourceFile() === owner.getSourceFile() && declaration.pos >= owner.pos && declaration.end <= owner.end && !visited.has(declaration)) {
      visited.add(declaration);
      const evidence = implementationEvidence(declaration.initializer, context, visited);
      evidence?.locals.add(declaration);
      return evidence;
    }
  }
  if (ts.isCallExpression(value) && value.arguments.length === 1 && ts.isPropertyAccessExpression(value.expression) && value.expression.name.text === 'freeze') {
    const declarations = checker.getSymbolAtLocation(value.expression.name)?.declarations;
    if (declarations?.some(declaration => program.isSourceFileDefaultLibrary(declaration.getSourceFile()))) {
      return implementationEvidence(value.arguments[0], context, visited);
    }
  }
  return null;
}

function factoryEvidence(body, evidenceFor) {
  if (!ts.isBlock(body)) return evidenceFor(body);
  let produced = null;
  const visit = node => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
    if (ts.isReturnStatement(node)) {
      const evidence = evidenceFor(node.expression);
      if (!evidence) return;
      produced ??= { objects: new Set(), locals: new Set() };
      for (const object of evidence.objects) produced.objects.add(object);
      for (const declaration of evidence.locals) produced.locals.add(declaration);
    } else ts.forEachChild(node, visit);
  };
  ts.forEachChild(body, visit);
  return produced;
}

function objectAnnotation(declaration) {
  if (declaration.type) return declaration.type;
  let expression = declaration.initializer;
  while (expression && ts.isParenthesizedExpression(expression)) expression = expression.expression;
  return expression && ts.isSatisfiesExpression(expression) ? expression.type : undefined;
}

function objectCandidate(declaration) {
  if (ts.isFunctionDeclaration(declaration) && declaration.name && declaration.body && declaration.type) {
    return { declaration, name: declaration.name, factory: declaration, type: declaration.type };
  }
  if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer) {
    const value = unwrap(declaration.initializer);
    const factory = ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : null;
    const type = factory ? factory.type : objectAnnotation(declaration);
    if (type) return { declaration, name: declaration.name, factory, type, value };
  }
  return null;
}

function candidateEvidence(candidate, checker, program, contract) {
  const { factory, declaration, value } = candidate;
  const evidenceFor = expression => implementationEvidence(expression, { checker, program, owner: factory ?? declaration, contract });
  return factory ? factoryEvidence(factory.body, evidenceFor) : evidenceFor(value);
}

/** Find members of returned or annotated objects that implement the selected interface member.
 * @param program - Workspace compiler program.
 * @param sources - Workspace source files to inspect for implementations.
 * @param token - Declaration or usage of the requested interface member.
 * @returns Compiler-style definition locations for the members proved by object construction.
 */
export function interfaceObjectMemberImplementations(program, sources, token) {
  const checker = program.getTypeChecker();
  const symbol = checker.getSymbolAtLocation(token);
  const declarations = symbol?.declarations?.filter(node =>
    (ts.isMethodSignature(node) || ts.isPropertySignature(node)) && ts.isInterfaceDeclaration(node.parent));
  if (!declarations?.length) return [];
  const key = symbol.getName(), matching = new Set(declarations), locations = [];
  const visit = node => {
    const candidate = objectCandidate(node);
    if (candidate) {
      const contract = checker.getTypeFromTypeNode(candidate.type);
      const property = checker.getPropertyOfType(contract, key);
      if (property?.declarations?.some(declaration => matching.has(declaration))) {
        const evidence = candidateEvidence(candidate, checker, program, contract);
        for (const object of evidence?.objects ?? []) {
          const member = checker.getPropertyOfType(checker.getTypeAtLocation(object), key)?.valueDeclaration;
          if (member?.parent !== object || !member.name) continue;
          const target = ts.isShorthandPropertyAssignment(member) ? checker.getShorthandAssignmentValueSymbol(member)?.valueDeclaration : member;
          const name = target?.name ?? member.name;
          const source = name.getSourceFile();
          const start = name.getStart(source);
          locations.push({ fileName: source.fileName, textSpan: { start, length: name.end - start } });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  for (const source of sources) ts.forEachChild(source, visit);
  return locations;
}

function usedInterfaceParameters(factory, checker, targets) {
  const candidates = new Map(), dependencies = new Map();
  for (const parameter of factory.parameters) {
    if (!parameter.type || !ts.isIdentifier(parameter.name)) continue;
    const symbol = checker.getSymbolAtLocation(parameter.name);
    const interfaces = targets(checker.getTypeFromTypeNode(parameter.type)).filter(node => node.kind === 'interface');
    if (symbol && interfaces.length) candidates.set(symbol, { name: parameter.name.text, interfaces });
  }
  const visit = node => {
    if (!candidates.size || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      const candidate = candidates.get(symbol);
      if (candidate) {
        candidates.delete(symbol);
        for (const target of candidate.interfaces) {
          const parameters = dependencies.get(target) ?? [];
          parameters.push(candidate.name);
          dependencies.set(target, parameters);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(factory.body);
  return dependencies;
}

/** Extract graph nodes and relationships from the compiler's versioned workspace sources.
 * @param program - TypeScript program using the current project's compiler options.
 * @param inputs - Discovered workspace sources with file names and content versions.
 * @param maxNodes - Maximum graph declarations to return.
 * @returns Workspace-local class heritage, interface implementations, and factory dependencies.
 */
export function buildTypeScriptClassGraph(program, inputs, maxNodes) {
  const checker = program.getTypeChecker();
  const nodes = [], edges = [], declared = new Map(), heritage = [], values = [];
  let limited = false;
  const add = (source, input, declaration, name, kind, members) => {
    if (nodes.length >= maxNodes) { limited = true; return null; }
    const title = name.getText(source);
    const node = { id: input.path + ':' + name.getStart(source), path: input.path, version: input.version, name: title, qualified: title,
      ...position(source, name), endLine: source.getLineAndCharacterOfPosition(declaration.getEnd()).line,
      kind, ...membersOf(source, members), unresolved: [], overrides: [] };
    nodes.push(node);
    return node;
  };
  for (const input of inputs) {
    const source = program.getSourceFile(input.file);
    if (!source) continue;
    const visit = declaration => {
      if ((ts.isClassDeclaration(declaration) || ts.isInterfaceDeclaration(declaration)) && declaration.name) {
        const kind = ts.isInterfaceDeclaration(declaration) ? 'interface'
          : declaration.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AbstractKeyword) ? 'abstract' : 'class';
        const node = add(source, input, declaration, declaration.name, kind, declaration.members);
        if (node) { declared.set(declaration, node); heritage.push({ declaration, node }); }
      } else {
        const candidate = objectCandidate(declaration);
        if (candidate) values.push({ ...candidate, source, input });
      }
      ts.forEachChild(declaration, visit);
    };
    ts.forEachChild(source, visit);
  }
  const targets = type => (type.getSymbol()?.declarations ?? []).map(declaration => declared.get(declaration)).filter(Boolean);
  const linked = new Set();
  const link = (from, to, kind, parameters) => {
    const key = from.id + '\0' + to.id + '\0' + (kind ?? '');
    if (from.id === to.id || linked.has(key)) return;
    linked.add(key);
    edges.push({ from: from.id, to: to.id, ...(kind ? { kind } : {}), ...(parameters ? { parameters } : {}) });
  };
  for (const { declaration, node } of heritage) {
    for (const clause of declaration.heritageClauses ?? []) {
      for (const base of clause.types) {
        const related = targets(checker.getTypeAtLocation(base));
        for (const target of related) link(node, target, clause.token === ts.SyntaxKind.ImplementsKeyword ? 'implements' : undefined);
      }
    }
  }
  const represented = new Map();
  for (const candidate of values) {
    const { declaration, source, input, name, factory, type } = candidate;
    const contract = checker.getTypeFromTypeNode(type);
    const interfaces = targets(contract).filter(node => node.kind === 'interface' && !represented.get(declaration)?.has(node.id));
    if (!interfaces.length) continue;
    const evidence = candidateEvidence(candidate, checker, program, contract);
    if (!evidence) continue;
    const node = add(source, input, declaration, name, factory ? 'factoryImplementation' : 'objectImplementation',
      [...new Set([...evidence.objects].flatMap(object => [...object.properties]))]);
    if (!node) continue;
    for (const target of interfaces) link(node, target, 'implements');
    if (!factory) continue;
    for (const [dependency, parameters] of usedInterfaceParameters(factory, checker, targets)) {
      link(node, dependency, 'dependency', parameters);
    }
    for (const local of evidence.locals) {
      const types = represented.get(local) ?? new Set();
      for (const target of interfaces) types.add(target.id);
      represented.set(local, types);
    }
  }
  return { nodes, edges, limited };
}
