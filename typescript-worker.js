/** Read-only compiler navigation in a disposable thread; no project plugins are executed. */
import { parentPort, workerData } from 'node:worker_threads';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { buildTypeScriptCallSequence } from './typescript-call-sequence.js';
import { buildTypeScriptClassGraph } from './typescript-class-graph.js';

const { root, file, text, line, character, definitionKind, hover, classGraph, callSequence } = workerData;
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
  } else if (hover) {
    const position = source.getPositionOfLineAndCharacter(line, character);
    parentPort.postMessage({ hover: hoverContent(program, service, position) });
  } else {
    const position = source.getPositionOfLineAndCharacter(line, character);
    const token = ts.getTokenAtPosition(source, position);
    const parent = token.parent;
    const memberDeclaration = (ts.isMethodSignature(parent) || ts.isPropertySignature(parent)) && parent.name === token;
    const implementation = definitionKind === 'implementation' || (definitionKind === null && memberDeclaration);
    const targets = implementation ? service.getImplementationAtPosition(file, position)
      : definitionKind === 'type' ? service.getTypeDefinitionAtPosition(file, position)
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
