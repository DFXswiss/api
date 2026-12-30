#!/usr/bin/env node
// Architecture check of the shared core package.
//
// Usage: node scripts/check-architecture.js <dir> [<dir> ...] [--built <dir> [<dir> ...]]
//
// What it is: a static guard over reviewed code against accidental or hidden
// module, global and environment access. Every rule except the internal names
// and forbidden words judges the TypeScript syntax tree (ts.createSourceFile),
// not the text: names and string values are compared by their decoded text,
// and an identifier written with a \u escape is itself a violation. Spacing,
// comments and escapes cannot hide a name written as an identifier or as a
// single string literal. A name assembled from parts (`+`, `join`, template
// parts) is not seen by the rules that compare string values, so the
// internal-name and forbidden-word rules miss it; code review covers that. A
// regular-expression literal is read only as raw text, so an escaped name in
// it is not decoded and gets through those two rules as well. A computed
// module name and a computed property key are refused, and the global object
// and `process` cannot be named directly. An assembled name passed as an
// argument to a runtime function (for example `__lookupGetter__` or
// `Object.defineProperty`) is not seen and can reach them; the check is a
// static guard, not a sandbox, and code review covers that.
// What it is not: a sandbox for hostile code. A determined author can find
// paths that no static check sees; code review and the review rules of this
// repository keep such code out, this check catches what a review may
// overlook.
//
// Each file below a source directory fails (exit 1) when it
//   - imports anything except the allowedPackages of architecture/denylist.json
//     and relative paths that resolve inside the scanned directory, through
//     import and export ... from declarations, import x = require(...),
//     import(...) (also in a type), require(...) or a /// <reference>; a module
//     name that is no fixed string counts as well; a symbolic link counts too
//                                                                  (import)
//   - names one of DYNAMIC_CODE_NAMES (require, module, eval, Function,
//     globalThis, global, Reflect, Proxy, constructor, ...) as an identifier,
//     a property name or a string value, reads a property with a computed key
//     (only string and number literals may stand in a[...] and in a computed
//     destructuring key; a computed member name of an object literal or a
//     class may also be a dotted name like an enum member), uses with,
//     import.meta or new.target, or writes an identifier with an escape
//                                                                (dynamic_code)
//   - names process, __dirname or __filename the same ways      (environment)
//   - contains an internal name of architecture/denylist.json, also in the
//     decoded value of an escaped string                        (internal_name)
//   - names a forbidden business area of architecture/denylist.json, also in
//     the decoded value of an escaped string                   (forbidden_word)
// Forbidden words match the start of an identifier part, case-insensitive:
// `amlRule`, `AML_CHECK` and `sanctionList` all hit; `sanctioned` hits as well.
// An allowedWords entry of the denylist lifts one word for one named file.
//
// Each *.js file below a --built directory (the tsc output) gets the import,
// dynamic_code and environment rules as well, with the relative paths bound to
// that directory; require may appear there only as a call with one fixed,
// allowed name (import). The helper functions tsc emits (__decorate,
// __metadata, __exportStar, ...) are skipped only when their statement equals
// the helper the installed TypeScript emits for tsconfig.build.json.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const packageRoot = path.join(__dirname, '..');
const denylist = JSON.parse(fs.readFileSync(path.join(packageRoot, 'architecture', 'denylist.json'), 'utf8'));
const ALLOWED_PACKAGES = denylist.allowedPackages;

// Names that load modules, run text as code, reach the global object or walk
// to the Function constructor, so a file could import or read the environment
// around the other rules. Each use counts: as an identifier, also an alias
// (`const r = require`), a property name (`x.constructor`, `{ constructor: f }`)
// or a string value (`a['constructor']`).
const DYNAMIC_CODE_NAMES = new Set([
  'require',
  'module',
  'eval',
  'Function',
  'globalThis',
  'global',
  'Reflect',
  'Proxy',
  'constructor',
  '__proto__',
  'getPrototypeOf',
  'setPrototypeOf',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'arguments',
  'caller',
  'callee',
  'prepareStackTrace',
  'captureStackTrace',
]);
// Names that read the environment of the process.
const ENVIRONMENT_NAMES = new Set(['process', '__dirname', '__filename']);

// The forbidden words a file may name: only the named entries of the
// denylist, each for exactly one file of the package.
function allowedWordsOf(file) {
  const relative = path.relative(packageRoot, path.resolve(file)).split(path.sep).join('/');
  return denylist.allowedWords.filter((entry) => entry.file === relative).map((entry) => entry.word);
}

// The files below dir, each with the scanned directory it belongs to.
function listFiles(dir, root = path.resolve(dir)) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) return [{ file: full, root, link: true }];
    if (entry.isDirectory()) return listFiles(full, root);
    return [{ file: full, root, link: false }];
  });
}

function lineOf(text, index) {
  return text.slice(0, index).split('\n').length;
}

// The script kind the parser reads a file with, by its lower-case extension.
function scriptKindOf(extension) {
  if (['.js', '.cjs', '.mjs'].includes(extension)) return ts.ScriptKind.JS;
  if (extension === '.tsx') return ts.ScriptKind.TSX;
  if (extension === '.jsx') return ts.ScriptKind.JSX;
  return ts.ScriptKind.TS;
}

function parse(file, text) {
  const kind = scriptKindOf(path.extname(file).toLowerCase());
  const setParentNodes = true;
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, setParentNodes, kind);
}

function lineOfNode(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

function isRequireCall(node) {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require';
}

function isFixedKey(node) {
  return ts.isStringLiteral(node) || ts.isNumericLiteral(node);
}

// A name like `FiatPaymentMethod.BANK`: identifiers joined by dots.
function isDottedName(node) {
  return ts.isIdentifier(node) || (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && isDottedName(node.expression));
}

// An object or array literal that is the target of a destructuring
// assignment, also nested: `({ [k]: f } = a)`, `[{ [k]: f }] = a`,
// `for ({ [k]: f } of a)`. Such a literal reads its keys.
function isAssignmentPattern(literal) {
  let node = literal;
  for (;;) {
    const parent = node.parent;
    if (ts.isParenthesizedExpression(parent) || ts.isArrayLiteralExpression(parent)) node = parent;
    else if (
      (ts.isPropertyAssignment(parent) && parent.initializer === node) ||
      ts.isShorthandPropertyAssignment(parent) ||
      ts.isSpreadAssignment(parent) ||
      ts.isSpreadElement(parent)
    ) {
      node = ts.isSpreadElement(parent) ? parent : parent.parent;
    } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      return parent.left === node;
    } else if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) {
      return parent.initializer === node;
    } else return false;
  }
}

// A computed property name that reads a property (destructuring) may only be
// a string or number literal; one that writes or declares a member (object
// literal, class, type) may also be a dotted name such as an enum member.
function computedNameProblem(node) {
  if (isFixedKey(node.expression)) return null;
  const owner = node.parent;
  const reads =
    ts.isBindingElement(owner) || (owner.parent !== undefined && ts.isObjectLiteralExpression(owner.parent) && isAssignmentPattern(owner.parent));
  if (reads) return 'reads a property with a computed key';
  return isDottedName(node.expression) ? null : 'uses a computed property name that is no literal or dotted name';
}

// The module specifiers of a file as the TypeScript parser sees them, so
// spacing, comments and quotes cannot hide one: import and export ... from
// declarations, import x = require(...), import(...) (also in a type) and
// require(...) calls. A specifier that is no plain string (or template literal
// without ${) is a computed name: `specifier` is then null.
function moduleSpecifiers(sourceFile) {
  const found = [];
  const add = (node, expression) => {
    const fixed = expression !== undefined && ts.isStringLiteralLike(expression);
    found.push({ node, specifier: fixed ? expression.text : null });
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) add(node, node.moduleSpecifier);
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) add(node, node.moduleSpecifier);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node, node.moduleReference.expression);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node, node.arguments.length === 1 ? node.arguments[0] : undefined);
    } else if (isRequireCall(node)) {
      add(node, node.arguments.length === 1 ? node.arguments[0] : undefined);
    } else if (ts.isImportTypeNode(node)) {
      const argument = node.argument;
      add(node, ts.isLiteralTypeNode(argument) ? argument.literal : undefined);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

// A relative path stays inside the scanned directory: `./x` and `../x` from a
// subdirectory are fine, `../../x` that leaves src (or dist) is not.
function staysInside(root, fromFile, relative) {
  if (relative.includes('\\')) return false;
  const target = path.relative(root, path.resolve(path.dirname(path.resolve(fromFile)), relative));
  return target !== '..' && !target.startsWith(`..${path.sep}`) && !path.isAbsolute(target);
}

function specifierProblem(root, file, specifier) {
  if (specifier === null) return 'imports a computed module name';
  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    return staysInside(root, file, specifier) ? null : `imports '${specifier}', which leaves the scanned directory`;
  }
  return ALLOWED_PACKAGES.includes(specifier) ? null : `imports '${specifier}'`;
}

// The helpers tsc emits for the package's compiler options, as the installed
// TypeScript writes them: a built file may hold exactly these statements.
let tscHelpers;
function helperName(statement) {
  if (!ts.isVariableStatement(statement) || statement.declarationList.declarations.length !== 1) return null;
  const name = statement.declarationList.declarations[0].name;
  return ts.isIdentifier(name) && /^__[A-Za-z]+$/.test(name.text) ? name.text : null;
}
function normalized(text) {
  return text.replace(/\r\n/g, '\n');
}
function referenceHelpers() {
  if (tscHelpers !== undefined) return tscHelpers;
  const configFile = path.join(packageRoot, 'tsconfig.build.json');
  const { config } = ts.readConfigFile(configFile, ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, packageRoot);
  const source = [
    "import d from 'a';",
    "import * as n from 'b';",
    "export * from 'c';",
    'export { d, n };',
    'declare const dec: any;',
    'export class C {',
    '  @dec p: string;',
    '  m(@dec x: string): string { return x; }',
    '}',
  ].join('\n');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { ...options, declaration: false, importHelpers: false, noEmitHelpers: false },
    fileName: 'helpers.ts',
  });
  const setParentNodes = true;
  const output = ts.createSourceFile('helpers.js', outputText, ts.ScriptTarget.Latest, setParentNodes, ts.ScriptKind.JS);
  tscHelpers = new Map();
  for (const statement of output.statements) {
    const name = helperName(statement);
    if (name !== null) tscHelpers.set(name, normalized(statement.getText(output)));
  }
  return tscHelpers;
}
function isTscHelper(sourceFile, statement) {
  const name = helperName(statement);
  return name !== null && referenceHelpers().get(name) === normalized(statement.getText(sourceFile));
}

function checkInternalNames(text, line = null) {
  const problems = [];
  for (const entry of denylist.internalNames) {
    for (const match of text.matchAll(new RegExp(entry.pattern, 'gi'))) {
      problems.push({ arm: 'internal_name', line: line ?? lineOf(text, match.index), text: entry.reason });
    }
  }
  return problems;
}

function identifierParts(word) {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((part) => part !== '')
    .map((part) => part.toLowerCase());
}

function checkForbiddenWords(text, allowedWords, line = null) {
  const problems = [];
  const forbiddenWords = denylist.forbiddenWords.filter((word) => !allowedWords.includes(word));
  for (const match of text.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    for (const part of identifierParts(match[0])) {
      const word = forbiddenWords.find((forbidden) => part.startsWith(forbidden));
      if (word !== undefined) {
        problems.push({ arm: 'forbidden_word', line: line ?? lineOf(text, match.index), text: `names '${word}' (${match[0]})` });
      }
    }
  }
  return problems;
}

// The rules on the syntax tree. built: a file of the tsc output, where
// require may appear only as a fixed, allowed call and the tsc helpers are
// skipped; otherwise a source file, whose escaped strings also get the
// internal names and the forbidden words except allowedWords.
function checkTree(file, text, root, { built, allowedWords }) {
  const sourceFile = parse(file, text);
  const problems = [];
  const report = (arm, node, message) => problems.push({ arm, line: lineOfNode(sourceFile, node), text: message });
  const reportAt = (arm, position, message) =>
    problems.push({ arm, line: sourceFile.getLineAndCharacterOfPosition(position).line + 1, text: message });

  const specifiers = moduleSpecifiers(sourceFile);
  for (const { node, specifier } of specifiers) {
    const problem = specifierProblem(root, file, specifier);
    if (problem !== null) report('import', node, problem);
  }
  // A reference path is resolved from the file's directory; an absolute path
  // (also a drive letter) is reported before, as it never stays inside.
  for (const reference of sourceFile.referencedFiles) {
    if (path.isAbsolute(reference.fileName) || /^[A-Za-z]:/.test(reference.fileName)) {
      reportAt('import', reference.pos, `references '${reference.fileName}', an absolute path`);
    } else if (!staysInside(root, file, reference.fileName)) {
      reportAt('import', reference.pos, `references '${reference.fileName}', which leaves the scanned directory`);
    }
  }
  for (const reference of [...sourceFile.typeReferenceDirectives, ...sourceFile.libReferenceDirectives]) {
    reportAt('import', reference.pos, `references '${reference.fileName}'`);
  }

  const helpers = new Set(built ? sourceFile.statements.filter((statement) => isTscHelper(sourceFile, statement)) : []);

  const visitName = (node, name) => {
    if (built && name === 'require') {
      // The name of every require(...) call is checked above.
      const call = node.parent;
      if (!(isRequireCall(call) && call.expression === node)) {
        report('import', node, 'uses require other than as a call');
      }
    } else if (DYNAMIC_CODE_NAMES.has(name)) {
      report('dynamic_code', node, `uses '${name}'`);
    } else if (ENVIRONMENT_NAMES.has(name)) {
      report('environment', node, `uses '${name}' (environment)`);
    }
  };

  const visit = (node) => {
    if (helpers.has(node)) return;
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      if (text.slice(node.getStart(sourceFile), node.end).includes('\\')) {
        report('dynamic_code', node, `writes the identifier '${node.text}' with an escape`);
      }
      visitName(node, node.text);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      // A tagged template with an invalid escape keeps its raw text here.
      const value = node.text;
      if (DYNAMIC_CODE_NAMES.has(value)) report('dynamic_code', node, `names '${value}' in a string`);
      if (ENVIRONMENT_NAMES.has(value)) report('environment', node, `names '${value}' in a string (environment)`);
      const raw = text.slice(node.getStart(sourceFile), node.end);
      if (!built && raw.includes('\\')) {
        const line = lineOfNode(sourceFile, node);
        problems.push(...checkInternalNames(value, line));
        problems.push(...checkForbiddenWords(value, allowedWords, line));
      }
    } else if (ts.isElementAccessExpression(node) && !isFixedKey(node.argumentExpression)) {
      report('dynamic_code', node, 'reads a property with a computed key');
    } else if (ts.isComputedPropertyName(node) && computedNameProblem(node) !== null) {
      report('dynamic_code', node, computedNameProblem(node));
    } else if (ts.isWithStatement(node)) {
      report('dynamic_code', node, 'uses with');
    } else if (ts.isMetaProperty(node)) {
      report('dynamic_code', node, `uses ${node.getText(sourceFile)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return problems;
}

function checkFile({ file, root, link }, { built }) {
  if (link) return [{ arm: 'import', line: 1, text: 'is a symbolic link', file }];
  const text = fs.readFileSync(file, 'utf8');
  const allowedWords = built ? [] : allowedWordsOf(file);
  const problems = checkTree(file, text, root, { built, allowedWords });
  if (!built) problems.push(...checkInternalNames(text), ...checkForbiddenWords(text, allowedWords));
  return problems.map((problem) => ({ ...problem, file }));
}

function main(args) {
  const builtAt = args.indexOf('--built');
  const dirs = builtAt === -1 ? args : args.slice(0, builtAt);
  const builtDirs = builtAt === -1 ? [] : args.slice(builtAt + 1);
  if (dirs.length === 0 || (builtAt !== -1 && builtDirs.length === 0)) {
    console.error('usage: check-architecture.js <dir> [<dir> ...] [--built <dir> [<dir> ...]]');
    return 2;
  }
  const files = dirs.flatMap((dir) => listFiles(dir));
  const builtFiles = builtDirs.flatMap((dir) => listFiles(dir)).filter((entry) => entry.link || entry.file.endsWith('.js'));
  if (files.length === 0 || (builtAt !== -1 && builtFiles.length === 0)) {
    console.error('FAIL: no files to check');
    return 1;
  }
  const problems = [...files.flatMap((entry) => checkFile(entry, { built: false })), ...builtFiles.flatMap((entry) => checkFile(entry, { built: true }))];
  for (const problem of problems) {
    console.error(`FAIL ${problem.arm}: ${problem.file}:${problem.line} ${problem.text}`);
  }
  if (problems.length > 0) return 1;
  const built = builtAt === -1 ? '' : `, ${builtFiles.length} built files`;
  console.log(`ok architecture: ${files.length} files${built}`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
