/** Read-only compiler navigation in a disposable thread; no project plugins are executed. */
import { parentPort, workerData } from 'node:worker_threads';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { buildTypeScriptCallSequence } from './typescript-call-sequence.js';
import { buildTypeScriptClassGraph, interfaceObjectMemberImplementations } from './typescript-class-graph.js';

const { root, file, text, line, character, definitionKind, hover, classGraph, callSequence, signatureHelp } = workerData;
const MAX_HOVER_TEXT = 16_384;

function hoverContent(program, service, position) {
  const info = service.getQuickInfoAtPosition(file, position);
  if (!info) return null;
  const documentation = ts.displayPartsToString(info.documentation).slice(0, MAX_HOVER_TEXT);
  const tags = [];
  const examples = [];
  let remaining = MAX_HOVER_TEXT - documentation.length;
  for (const tag of info.tags ?? []) {
    if (remaining <= 0) break;
    const text = ts.displayPartsToString(tag.text);
    const value = tag.name === 'example' ? text.trim() : '@' + tag.name + (text ? ' ' + text : '');
    if (!value) continue;
    const target = tag.name === 'example' ? examples : tags;
    target.push(value.slice(0, remaining));
    remaining -= value.length + 2;
  }
  const definition = service.getDefinitionAtPosition(file, position)?.find(candidate => {
    const target = program.getSourceFile(candidate.fileName);
    return target && program.isSourceFileDefaultLibrary(target);
  });
  const standardLibrary = definition && [definition.containerName, definition.name].filter(Boolean).join('.');
  return {
    signature: ts.displayPartsToString(info.displayParts).slice(0, MAX_HOVER_TEXT),
    documentation,
    ...(tags.length ? { tags: tags.join('\n\n') } : {}),
    ...(examples.length ? { examples } : {}),
    ...(standardLibrary ? { standardLibrary } : {}),
  };
}

function signatureContent(program, source, service, position) {
  const result = service.getSignatureHelpItems(file, position, { triggerReason: { kind: 'invoked' } });
  const item = result?.items[result.selectedItemIndex];
  if (!item) return null;
  const argument = item.isVariadic ? Math.min(result.argumentIndex, item.parameters.length - 1) : result.argumentIndex;
  let declarations;
  const opening = Math.max(0, result.applicableSpan.start - 1);
  for (let node = ts.getTokenAtPosition(source, opening); node; node = node.parent) {
    if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments?.pos === result.applicableSpan.start) {
      declarations = program.getTypeChecker().getResolvedSignature(node)?.getDeclaration()?.parameters;
      break;
    }
  }
  let remaining = MAX_HOVER_TEXT;
  const take = (text, max) => {
    const value = text.slice(0, Math.min(remaining, max));
    remaining -= value.length;
    return value;
  };
  const prefix = take(ts.displayPartsToString(item.prefixDisplayParts), 1024);
  const suffix = take(ts.displayPartsToString(item.suffixDisplayParts), 1024);
  const separator = take(ts.displayPartsToString(item.separatorDisplayParts), 32);
  const parameters = item.parameters.map((parameter, index) => {
    const declaration = declarations?.[index];
    let label = ts.displayPartsToString(parameter.displayParts);
    if (declaration?.initializer && ts.isIdentifier(declaration.name) && declaration.name.text === parameter.name) {
      const name = parameter.name;
      if (label.startsWith(name + '?')) label = name + label.slice(name.length + 1);
      const initializer = declaration.initializer.getText();
      label += ' = ' + (initializer.length > 100 ? initializer.slice(0, 99) + '…' : initializer);
    }
    return take(label, 1024);
  });
  const parameterDocumentation = take(ts.displayPartsToString(item.parameters[argument]?.documentation), 4096);
  const documentation = take(ts.displayPartsToString(item.documentation), 4096);
  return { prefix, suffix, separator, parameters, argument, parameterDocumentation, documentation };
}

let service, runtimeService;
try {
  const configPath = ts.findConfigFile(dirname(file), ts.sys.fileExists, 'tsconfig.json')
    ?? ts.findConfigFile(dirname(file), ts.sys.fileExists, 'jsconfig.json');
  let options = { allowJs: true, checkJs: true, target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  let files = [file];
  let hasConfiguredFiles = false;
  if (configPath) {
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, '\n'));
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
    // A detached file still has usable navigation even when excluded by the project's include list.
    options = { ...parsed.options, allowJs: true };
    hasConfiguredFiles = parsed.fileNames.length > 0;
    files = [...new Set([...parsed.fileNames, file])];
  }
  const snapshots = new Map(classGraph?.inputs.map(input => [input.file, input.text]));
  if (classGraph) {
    const configured = new Set(files.map(name => resolve(name)));
    files = classGraph.inputs.filter(input => !hasConfiguredFiles || configured.has(input.file)).map(input => input.file);
  }
  const read = name => snapshots.get(resolve(name)) ?? (resolve(name) === file ? text : ts.sys.readFile(name));
  const createService = (compilerOptions, entryFiles = files) => ts.createLanguageService({
    ...ts.sys,
    useCaseSensitiveFileNames: () => ts.sys.useCaseSensitiveFileNames,
    getCompilationSettings: () => compilerOptions,
    getCurrentDirectory: () => root,
    getScriptFileNames: () => entryFiles,
    getScriptVersion: () => '0',
    getScriptSnapshot: name => { const value = read(name); return value === undefined ? undefined : ts.ScriptSnapshot.fromString(value); },
    getDefaultLibFileName: opts => ts.getDefaultLibFilePath(opts),
  });
  service = createService(options);
  const program = service.getProgram();
  const source = program?.getSourceFile(file);
  if (!source) throw new Error('source is not in the language-service program');
  if (classGraph) {
    parentPort.postMessage(buildTypeScriptClassGraph(program, classGraph.inputs, classGraph.maxNodes));
  } else if (callSequence) {
    const position = source.getPositionOfLineAndCharacter(line, character);
    const loadRuntime = () => {
      runtimeService = createService({ ...options, noDtsResolution: true, maxNodeModuleJsDepth: Number.MAX_SAFE_INTEGER, noLib: true, types: [] }, [file]);
      return { service: runtimeService, program: runtimeService.getProgram() };
    };
    parentPort.postMessage({ sequence: buildTypeScriptCallSequence({ program, service }, source, position, root, loadRuntime) });
  } else if (signatureHelp) {
    const position = source.getPositionOfLineAndCharacter(line, character);
    parentPort.postMessage({ signature: signatureContent(program, source, service, position) });
  } else if (hover) {
    const position = source.getPositionOfLineAndCharacter(line, character);
    parentPort.postMessage({ hover: hoverContent(program, service, position) });
  } else {
    const position = source.getPositionOfLineAndCharacter(line, character);
    const token = ts.getTokenAtPosition(source, position);
    const parent = token.parent;
    const memberDeclaration = (ts.isMethodSignature(parent) || ts.isPropertySignature(parent)) && parent.name === token;
    const implementation = definitionKind === 'implementation' || (definitionKind === null && memberDeclaration);
    const targets = implementation ? (() => {
      const sources = program.getSourceFiles().filter(source => {
        const path = relative(root, source.fileName);
        const segments = path.split(sep);
        return !source.isDeclarationFile && !isAbsolute(path) && segments[0] !== '..' && !segments.includes('node_modules');
      });
      return [...(service.getImplementationAtPosition(file, position) ?? []), ...interfaceObjectMemberImplementations(program, sources, token)];
    })() : definitionKind === 'type' ? service.getTypeDefinitionAtPosition(file, position)
      : service.getDefinitionAtPosition(file, position);
    const locations = (targets ?? []).map(definition => {
      const target = program.getSourceFile(definition.fileName);
      if (!target) throw new Error('definition source is unavailable');
      return { uri: pathToFileURL(definition.fileName).href,
        ...(program.isSourceFileDefaultLibrary(target) ? { standardLibrary: true } : {}), range: {
        start: target.getLineAndCharacterOfPosition(definition.textSpan.start),
        end: target.getLineAndCharacterOfPosition(definition.textSpan.start + definition.textSpan.length),
      } };
    });
    parentPort.postMessage({ locations, ...(implementation ? { implementation: true } : {}) });
  }
} catch (error) {
  parentPort.postMessage({ error: error.message });
} finally {
  runtimeService?.dispose();
  service?.dispose();
}
