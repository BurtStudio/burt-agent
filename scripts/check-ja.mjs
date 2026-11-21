// Static Japanese coverage: existing Acorn only; no eval and no application imports.
import { parse } from 'acorn';
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const unknown = reason => ({ kind: 'unknown', reason });
const scalar = (value, extra = {}) => ({ kind: 'scalar', value, ...extra });
const array = items => ({ kind: 'array', items });
const object = entries => ({ kind: 'object', entries });
const isString = value => value.kind === 'scalar' && typeof value.value === 'string';
const han = text => /[\u3400-\u9fff]/u.test(text);
const literal = node => node?.type === 'Literal' && typeof node.value === 'string' ? node.value : node?.type === 'TemplateLiteral' && !node.expressions.length ? node.quasis[0].value.cooked : undefined;
const property = node => node?.type === 'Identifier' ? node.name : node?.type === 'Literal' ? String(node.value) : undefined;
const dedupe = values => { const seen = new Set(); return values.filter(value => { const key = JSON.stringify(value); if (seen.has(key)) return false; seen.add(key); return true; }); };
const children = node => Object.entries(node).flatMap(([key, value]) => ['loc', 'start', 'end', 'range'].includes(key) ? [] : Array.isArray(value) ? value.filter(item => item?.type) : value?.type ? [value] : []);
function walk(node, visit) { visit(node); children(node).forEach(child => walk(child, visit)); }
function parsed(file, root) {
  const code = readFileSync(file, 'utf8');
  return { file: relative(root, file), code, ast: parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true }) };
}
const at = (node, source) => ({ file: source.file, line: node.loc.start.line, column: node.loc.start.column + 1 });

// Build actual lexical bindings instead of matching variable names globally.
function scopesFor(ast) {
  const scopes = new WeakMap();
  function bind(pattern, record, scope, path = []) {
    if (!pattern) return;
    if (pattern.type === 'Identifier') scope.bindings.set(pattern.name, { ...record, path });
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((element, index) => bind(element, record, scope, [...path, index]));
    else if (pattern.type === 'ObjectPattern') pattern.properties.forEach(prop => bind(prop.type === 'RestElement' ? prop : prop.value, record, scope, [...path, property(prop.key)]));
    else if (pattern.type === 'AssignmentPattern') bind(pattern.left, { ...record, defaultValue: pattern.right }, scope, path);
    else if (pattern.type === 'RestElement') bind(pattern.argument, { ...record, rest: true }, scope, path);
  }
  function visit(node, inherited) {
    let scope = inherited;
    if (['Program', 'BlockStatement', 'CatchClause'].includes(node.type)) scope = { parent: inherited, bindings: new Map() };
    if (['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(node.type)) {
      if (node.type === 'FunctionDeclaration' && node.id) inherited.bindings.set(node.id.name, { unsupported: 'function declaration', path: [] });
      scope = { parent: inherited, bindings: new Map() };
      node.params.forEach((parameter, index) => bind(parameter, { parameter: { fn: node, index } }, scope));
    }
    scopes.set(node, scope);
    if (node.type === 'VariableDeclarator') bind(node.id, { initializer: node.init }, scope);
    if (node.type === 'ImportDeclaration') node.specifiers.forEach(spec => scope.bindings.set(spec.local.name, { unsupported: 'imported value', path: [] }));
    if (node.type === 'CatchClause') bind(node.param, { unsupported: 'caught error' }, scope);
    children(node).forEach(child => visit(child, scope));
  }
  visit(ast, { parent: null, bindings: new Map() });
  return scopes;
}

// A deliberately finite abstract interpreter: literals, tables, runtime table
// selection, map callback destructuring, Object.entries/values, find/filter/slice.
// Anything else stays unresolved; no function is invoked.
function resolverFor(source) {
  const scopes = scopesFor(source.ast), parents = new WeakMap();
  walk(source.ast, node => children(node).forEach(child => parents.set(child, node)));
  function slot(values, key) {
    return dedupe(values.flatMap(value => {
      if (value.kind === 'array') return key === undefined ? value.items.flat() : value.items[Number(key)] ?? [unknown(`array index ${String(key)} is unavailable`)];
      if (value.kind === 'object') return key === undefined ? Object.values(value.entries).flat() : value.entries[String(key)] ?? [unknown(`property ${String(key)} is unavailable`)];
      return [value.kind === 'unknown' ? value : unknown('indexing a non-table value')];
    }));
  }
  function parameterValues(parameter, stack, depth) {
    const call = parents.get(parameter.fn);
    if (parameter.index !== 0 || call?.type !== 'CallExpression' || call.arguments[0] !== parameter.fn || call.callee.type !== 'MemberExpression' || call.callee.computed || !['map', 'flatMap', 'filter', 'find', 'forEach'].includes(call.callee.property.name)) return [unknown('parameter has no finite table source')];
    return slot(evaluate(call.callee.object, stack, depth + 1), undefined);
  }
  function evaluate(node, stack = new Set(), depth = 0) {
    if (!node) return [unknown('missing expression')];
    if (depth > 40) return [unknown('table resolution depth exceeded')];
    if (node.type === 'Literal') return [scalar(node.value)];
    if (node.type === 'ChainExpression') return evaluate(node.expression, stack, depth + 1);
    if (node.type === 'TemplateLiteral') {
      let value = node.quasis[0].value.cooked;
      node.expressions.forEach((expression, index) => value += `{${index}}${node.quasis[index + 1].value.cooked}`);
      return [scalar(value, node.expressions.length ? { templateExpressions: node.expressions.map(expression => source.code.slice(expression.start, expression.end)) } : {})];
    }
    if (node.type === 'Identifier') {
      let scope = scopes.get(node), record;
      while (scope && !(record = scope.bindings.get(node.name))) scope = scope.parent;
      if (!record) return [unknown(`unbound identifier ${node.name}`)];
      if (stack.has(record)) return [unknown(`cyclic binding ${node.name}`)];
      if (record.unsupported) return [unknown(record.unsupported)];
      const next = new Set([...stack, record]);
      let values = record.parameter ? parameterValues(record.parameter, next, depth + 1) : evaluate(record.initializer, next, depth + 1);
      for (let index = 0; index < record.path.length; index++) {
        const key = record.path[index];
        values = record.rest && index === record.path.length - 1 ? values.map(value => value.kind === 'array' ? array(value.items.slice(Number(key))) : unknown('rest requires a literal array')) : slot(values, key);
      }
      return record.defaultValue ? dedupe([...values, ...evaluate(record.defaultValue, next, depth + 1)]) : values;
    }
    if (node.type === 'ArrayExpression') {
      let variants = [[]];
      for (const element of node.elements) {
        if (element?.type !== 'SpreadElement') { const values = evaluate(element, stack, depth + 1); variants.forEach(row => row.push(values)); continue; }
        variants = variants.flatMap(row => evaluate(element.argument, stack, depth + 1).map(value => value.kind === 'array' ? [...row, ...value.items] : [...row, [unknown('unresolved array spread')]]));
        if (variants.length > 100) return [unknown('table variants exceeded limit')];
      }
      return dedupe(variants.map(array));
    }
    if (node.type === 'ObjectExpression') {
      const entries = Object.create(null);
      for (const prop of node.properties) {
        if (prop.type !== 'Property' || prop.computed || prop.method || prop.kind !== 'init') return [unknown('object is not a literal table')];
        entries[property(prop.key)] = evaluate(prop.value, stack, depth + 1);
      }
      return [object(entries)];
    }
    if (node.type === 'ConditionalExpression') return dedupe([...evaluate(node.consequent, stack, depth + 1), ...evaluate(node.alternate, stack, depth + 1)]);
    if (node.type === 'LogicalExpression' && ['??', '||'].includes(node.operator)) return dedupe([...evaluate(node.left, stack, depth + 1), ...evaluate(node.right, stack, depth + 1)]);
    if (node.type === 'MemberExpression') {
      const values = evaluate(node.object, stack, depth + 1);
      if (!node.computed) return slot(values, property(node.property));
      const keys = evaluate(node.property, stack, depth + 1);
      // Runtime keys may select every member of a finite table. Unknown fallback
      // values in `TABLE[key] ?? arbitraryText` still produce diagnostics.
      return dedupe(keys.flatMap(key => slot(values, key.kind === 'scalar' ? key.value : undefined)));
    }
    if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed) {
      const method = node.callee.property.name, receiver = node.callee.object;
      if (receiver.type === 'Identifier' && receiver.name === 'Object' && ['entries', 'values', 'keys', 'freeze'].includes(method) && node.arguments.length === 1) {
        const values = evaluate(node.arguments[0], stack, depth + 1);
        if (method === 'freeze') return values;
        return values.map(value => value.kind !== 'object' ? unknown(`Object.${method} requires a literal table`) : array(Object.entries(value.entries).map(([key, item]) => method === 'entries' ? [array([[scalar(key)], item])] : method === 'keys' ? [scalar(key)] : item)));
      }
      const values = evaluate(receiver, stack, depth + 1);
      if (method === 'find') return slot(values, undefined);
      if (method === 'filter') return values;
      if (method === 'slice') {
        const bounds = node.arguments.map(arg => evaluate(arg, stack, depth + 1));
        if (bounds.some(bound => bound.length !== 1 || bound[0].kind !== 'scalar' || !Number.isInteger(bound[0].value))) return [unknown('slice bounds must be integer literals')];
        return values.map(value => value.kind === 'array' ? array(value.items.slice(bounds[0]?.[0].value, bounds[1]?.[0].value)) : unknown('slice requires a literal array'));
      }
    }
    return [unknown(`unsupported expression ${node.type}`)];
  }
  return { evaluate, slot };
}

function jsFiles(dir) { return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? jsFiles(resolve(dir, entry.name)) : entry.isFile() && entry.name.endsWith('.js') ? [resolve(dir, entry.name)] : []); }

/** Returns source strings AND diagnostics. Consumers must check unresolved/errors. */
export function japaneseSources(root = process.cwd()) {
  root = resolve(root);
  const files = [resolve(root, 'web/public/app.js'), ...jsFiles(resolve(root, 'web/public/js'))];
  const sources = new Map(), unresolved = [], templates = [], errors = [], htmlKeys = [];
  let english;
  function add(text, node, source, kind) {
    const points = sources.get(text) ?? [];
    points.push({ ...at(node, source), kind });
    sources.set(text, dedupe(points));
  }
  for (const file of files) {
    let source;
    try { source = parsed(file, root); } catch (error) { errors.push({ file: relative(root, file), reason: error.message }); continue; }
    // Translation catalogues are validated separately, not extracted as English.
    if (/[/\\]ja(?:[.-][^/\\]+)?\.js$/.test(file)) continue;
    const resolver = resolverFor(source);
    const problem = (node, reason) => unresolved.push({ ...at(node, source), expression: source.code.slice(node.start, node.end), reason });
    function consume(node, values) {
      for (const value of values) {
        if (!isString(value)) { problem(node, value.reason ?? 'English argument is not a string'); continue; }
        add(value.value, node, source, 'tr');
        if (value.templateExpressions) {
          templates.push({ ...at(node, source), source: value.value, expressions: value.templateExpressions });
          problem(node, 'Interpolated tr argument needs a stable literal and formatText(..., values).');
        }
      }
    }
    walk(source.ast, node => {
      if (source.file === 'web/public/js/i18n.js' && node.type === 'VariableDeclarator' && node.id.name === 'DICT') {
        const tables = resolver.slot(resolver.evaluate(node.init), 'en');
        if (tables.length !== 1 || tables[0].kind !== 'object') errors.push({ ...at(node, source), reason: 'DICT.en is not a finite literal dictionary' });
        else {
          english = tables[0].entries;
          for (const [key, values] of Object.entries(english)) {
            if (values.length !== 1 || !isString(values[0]) || values[0].templateExpressions) errors.push({ ...at(node, source), reason: `DICT.en[${key}] is not a string literal` });
            else add(values[0].value, node, source, `dictionary:${key}`);
          }
        }
      }
      if (node.type === 'ArrayExpression') {
        for (let index = 0; index + 1 < node.elements.length; index++) {
          const zh = literal(node.elements[index]), en = literal(node.elements[index + 1]);
          if (zh !== undefined && en !== undefined && han(zh) && !han(en)) add(en, node.elements[index + 1], source, 'bilingual-table');
        }
      }
      if (node.type === 'Property' && !node.computed && !node.method) {
        const zh = property(node.key), en = literal(node.value);
        if (zh !== undefined && en !== undefined && han(zh) && !han(en)) add(en, node.value, source, 'bilingual-object');
      }
      if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'tr') {
        if (node.arguments.length === 1 && node.arguments[0].type === 'SpreadElement') consume(node, resolver.slot(resolver.evaluate(node.arguments[0].argument), 1));
        else if (node.arguments.length === 2 && !node.arguments.some(arg => arg.type === 'SpreadElement')) consume(node, resolver.evaluate(node.arguments[1]));
        else problem(node, 'tr requires two arguments or one resolved bilingual-table spread');
      }
    });
  }
  if (!english) errors.push({ file: 'web/public/js/i18n.js', reason: 'Missing DICT.en source dictionary' });
  const html = readFileSync(resolve(root, 'web/public/index.html'), 'utf8');
  // Attribute-only matching: HTML is not executed. All three supported variants.
  for (const match of html.matchAll(/\bdata-i18n(?:-placeholder|-aria)?\s*=\s*(["'])(.*?)\1/g)) {
    const key = match[2], line = html.slice(0, match.index).split('\n').length;
    htmlKeys.push({ key, file: 'web/public/index.html', line });
    if (!english || !Object.hasOwn(english, key)) errors.push({ file: 'web/public/index.html', line, reason: `Unknown i18n key ${key}` });
  }
  const entries = [...sources].sort(([a], [b]) => a.localeCompare(b));
  return { sources: entries.map(([text]) => text), locations: Object.fromEntries(entries), unresolved: dedupe(unresolved), templates: dedupe(templates), htmlKeys, errors };
}

// Multisets permit reordering but preserve repeated occurrences.
export function placeholders(text) {
  const counts = new Map();
  for (const match of text.matchAll(/\{([A-Za-z_][A-Za-z_0-9]*|\d+)\}/g)) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  return [...counts].sort(([a], [b]) => a.localeCompare(b));
}
function readJapanese(root) {
  const file = resolve(root, 'web/public/js/ja.js'), entries = Object.create(null), errors = [];
  if (!existsSync(file)) return { entries, errors: [{ file: 'web/public/js/ja.js', reason: 'Japanese catalogue is missing' }] };
  let source;
  try { source = parsed(file, root); } catch (error) { return { entries, errors: [{ file: relative(root, file), reason: error.message }] }; }
  let found = false;
  walk(source.ast, node => {
    if (node.type !== 'VariableDeclarator' || node.id.name !== 'JA') return;
    found = true;
    let value = node.init;
    if (value?.type === 'CallExpression' && value.callee.type === 'MemberExpression' && !value.callee.computed && value.callee.object.name === 'Object' && value.callee.property.name === 'freeze' && value.arguments.length === 1) value = value.arguments[0];
    if (value?.type !== 'ObjectExpression') { errors.push({ ...at(node, source), reason: 'JA must be a literal object' }); return; }
    for (const prop of value.properties) {
      const key = prop.type === 'Property' && !prop.computed && !prop.method && prop.kind === 'init' ? property(prop.key) : undefined;
      const text = key !== undefined ? literal(prop.value) : undefined;
      if (key === undefined || text === undefined) { errors.push({ ...at(prop, source), reason: 'JA must contain literal string properties only' }); continue; }
      if (Object.hasOwn(entries, key)) errors.push({ ...at(prop, source), reason: `Duplicate JA key: ${key}` });
      entries[key] = text;
    }
  });
  if (!found) errors.push({ file: source.file, reason: 'JA declaration was not found' });
  return { entries, errors };
}
export function checkJapanese(root = process.cwd()) {
  root = resolve(root);
  const extracted = japaneseSources(root), japanese = readJapanese(root);
  const missing = extracted.sources.filter(source => !Object.hasOwn(japanese.entries, source) || !japanese.entries[source].trim());
  const placeholderMismatch = extracted.sources.filter(source => Object.hasOwn(japanese.entries, source) && JSON.stringify(placeholders(source)) !== JSON.stringify(placeholders(japanese.entries[source]))).map(source => ({ source, expected: placeholders(source), actual: placeholders(japanese.entries[source]), locations: extracted.locations[source] }));
  return { ...extracted, missing, placeholderMismatch, errors: [...extracted.errors, ...japanese.errors] };
}
function main() {
  const args = process.argv.slice(2), exporting = args[0] === '--export';
  if ((exporting && (args.length !== 2 || !args[1])) || (!exporting && args.length)) throw new Error('Usage: check-ja.mjs [--export <path>]');
  const report = exporting ? japaneseSources() : checkJapanese();
  if (exporting) writeFileSync(resolve(args[1]), JSON.stringify(report.sources, null, 2) + '\n');
  console.log(JSON.stringify({
    sources: report.sources.length, missing: report.missing?.length ?? null,
    placeholderMismatch: report.placeholderMismatch?.length ?? null,
    unresolved: report.unresolved, errors: report.errors,
    missingEntries: report.missing?.map(source => ({ source, locations: report.locations[source] })),
    placeholderMismatchEntries: report.placeholderMismatch, templates: report.templates,
    ...(exporting ? { exported: resolve(args[1]) } : {}),
  }, null, 2));
  if (report.unresolved.length || report.errors.length || report.missing?.length || report.placeholderMismatch?.length) process.exitCode = 1;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; }
}
