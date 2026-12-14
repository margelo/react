'use strict';

/* eslint-disable no-for-of-loops/no-for-of-loops */

// Builds a bundle that Static Hermes can compile in typed mode
// (`shermes -typed -parse-flow`).
//
// Rollup cannot parse Flow, so the types that typed mode can use are carried
// through the build as comments:
//
// 1. `hermesTypedAnnotations` runs before flow-remove-types. It translates the
//    Flow types that typed mode understands into marker comments: declared
//    types, and the types Flow infers for unannotated bindings and for Fibers
//    reached through untyped objects.
// 2. `hermesTypedOutput` runs on the bundled chunk instead of Closure. It turns
//    the markers back into annotations and rewrites the code that typed mode
//    would otherwise reject or change the meaning of.
//
// Every type that is not translated is left out, which typed mode reads as
// `any`. Typed mode trusts annotations: a value cast to a class is only checked
// to be an object, so only types that are always true at runtime are kept.

const {execFileSync} = require('child_process');
const path = require('path');
const flowBin = require('flow-bin');
const {parse} = require('hermes-parser');
const MagicString = require('magic-string');

// Flow type names that typed mode can use, and what they become.
const classTypes = new Map([
  ['Fiber', 'FiberNode'],
  ['Hook', 'HookNode'],
  ['HookNode', 'HookNode'],
  ['Effect', 'EffectNode'],
  ['EffectNode', 'EffectNode'],
  ['FunctionComponentUpdateQueue', 'FunctionComponentUpdateQueueNode'],
  ['FunctionComponentUpdateQueueNode', 'FunctionComponentUpdateQueueNode'],
]);
const numberTypes = new Set([
  'Lane',
  'Lanes',
  'Flags',
  'WorkTag',
  'TypeOfMode',
  'HookFlags',
  'RootTag',
  'EventPriority',
]);

function translateType(node) {
  if (node == null) {
    return null;
  }
  switch (node.type) {
    case 'TypeAnnotation':
      return translateType(node.typeAnnotation);
    case 'NumberTypeAnnotation':
      return 'number';
    case 'GenericTypeAnnotation': {
      if (node.id.type !== 'Identifier' || node.typeParameters != null) {
        return null;
      }
      const name = node.id.name;
      if (numberTypes.has(name)) {
        return 'number';
      }
      // React passes null for some non-nullable Fibers (with a $FlowFixMe),
      // so class types are always nullable.
      const classType = classTypes.get(name);
      return classType === undefined ? null : '?' + classType;
    }
    case 'NullableTypeAnnotation': {
      const inner = translateType(node.typeAnnotation);
      return inner !== null && inner !== 'number' ? inner : null;
    }
    case 'UnionTypeAnnotation': {
      let objectType = null;
      for (const member of node.types) {
        if (
          member.type === 'NullLiteralTypeAnnotation' ||
          member.type === 'VoidTypeAnnotation'
        ) {
          continue;
        }
        const translated = translateType(member);
        if (
          translated === null ||
          translated === 'number' ||
          (objectType !== null && objectType !== translated)
        ) {
          return null;
        }
        objectType = translated;
      }
      return objectType;
    }
    default:
      return null;
  }
}

function forEachNode(node, visit, parent = null) {
  if (node === null || typeof node !== 'object') {
    return;
  }
  if (Array.isArray(node)) {
    for (const child of node) {
      forEachNode(child, visit, parent);
    }
    return;
  }
  if (typeof node.type !== 'string') {
    return;
  }
  if (visit(node, parent) === false) {
    return;
  }
  for (const key in node) {
    if (
      key === 'parent' ||
      key === 'loc' ||
      key === 'range' ||
      key === 'typeAnnotation' ||
      key === 'returnType' ||
      key === 'typeParameters'
    ) {
      continue;
    }
    forEachNode(node[key], visit, node);
  }
}

function isFunction(node) {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

// Flow's inferred types, from the running Flow server (`yarn flow custom`).
const inferredTypesCache = new Map();
function inferredTypes(file) {
  let types = inferredTypesCache.get(file);
  if (types !== undefined) {
    return types;
  }
  let output;
  try {
    output = execFileSync(
      flowBin,
      ['dump-types', '--json', '--quiet', '--no-auto-start', file],
      {cwd: path.join(__dirname, '../../..'), maxBuffer: 1 << 30}
    );
  } catch (error) {
    throw new Error(
      'HERMES_BUILD=typed reads the types Flow infers. Start the Flow ' +
        'server for the bundle first, for example with `yarn flow custom`.\n' +
        String(error.stderr || error.message)
    );
  }
  types = new Map();
  for (const entry of JSON.parse(output)) {
    if (entry.type.startsWith('class ') || entry.type.startsWith('type ')) {
      continue;
    }
    const {start, end} = entry.loc;
    const key = `${start.line}:${start.column}:${end.line}:${end.column}`;
    if (!types.has(key)) {
      types.set(key, entry.type);
    }
  }
  inferredTypesCache.set(file, types);
  return types;
}

const translatedStrings = new Map();
function translateTypeString(type) {
  let translated = translatedStrings.get(type);
  if (translated === undefined) {
    try {
      const ast = parse(`type T = ${type};`, {flow: 'all'});
      translated = translateType(ast.body[0].right);
    } catch {
      translated = null;
    }
    translatedStrings.set(type, translated);
  }
  return translated;
}

// The type Flow inferred for the source span of `node`. Flow columns start at
// 1 and its spans include their last column.
function inferredType(types, node, length) {
  const {start, end} = node.loc;
  const endLine = length === undefined ? end.line : start.line;
  const endColumn = length === undefined ? end.column : start.column + length;
  const type = types.get(
    `${start.line}:${start.column + 1}:${endLine}:${endColumn}`
  );
  return type === undefined ? null : translateTypeString(type);
}

function hermesTypedAnnotations() {
  return {
    name: 'hermes-typed-annotations',
    transform(code, id) {
      if (!id.endsWith('.js') || !code.includes('@flow')) {
        return null;
      }
      const types = inferredTypes(id);
      const ast = parse(code, {flow: 'all', sourceType: 'module'});
      const s = new MagicString(code);
      // A binding keeps its declared type when it has one; typed mode reads a
      // declared type it cannot use as `any`. Otherwise it gets the type Flow
      // inferred.
      const bindingType = binding =>
        binding.typeAnnotation != null
          ? translateType(binding.typeAnnotation)
          : inferredType(types, binding, binding.name.length);
      forEachNode(ast, node => {
        if (isFunction(node)) {
          for (const param of node.params) {
            if (param.type === 'Identifier') {
              const type = bindingType(param);
              if (type === null) {
                continue;
              }
              // `x => ...` needs parentheses to take an annotation.
              const needsParentheses =
                node.type === 'ArrowFunctionExpression' &&
                node.params.length === 1 &&
                !code.slice(node.range[0], param.range[0]).includes('(');
              s.appendLeft(
                param.range[0],
                (needsParentheses ? '(' : '') + `/*@ht:${type}*/`
              );
              if (needsParentheses) {
                s.appendLeft(param.range[1], ')');
              }
            }
          }
          const returnType = translateType(node.returnType);
          if (returnType !== null && node.body.type === 'BlockStatement') {
            s.appendLeft(node.body.range[0], `/*@htr:${returnType}*/`);
          }
        } else if (
          node.type === 'VariableDeclarator' &&
          node.id.type === 'Identifier'
        ) {
          const type = bindingType(node.id);
          if (type !== null) {
            s.appendLeft(node.id.range[0], `/*@ht:${type}*/`);
          }
        } else if (
          node.type === 'MemberExpression' &&
          node.object.type !== 'Identifier' &&
          node.object.type !== 'ThisExpression' &&
          node.object.type !== 'Super'
        ) {
          // Typed objects are read-only to untyped code, so a Fiber reached
          // through an untyped object (`root.current.flags = ...`) is cast.
          const type = inferredType(types, node.object);
          if (type !== null && type.startsWith('?')) {
            s.prependRight(
              node.object.range[0],
              `__hermesCast_${type.slice(1)}(`
            );
            s.appendLeft(node.object.range[1], ')');
          }
        } else if (
          node.type === 'PropertyDefinition' &&
          node.declare &&
          node.key.type === 'Identifier'
        ) {
          const type = translateType(node.typeAnnotation) ?? 'any';
          s.overwrite(
            node.range[0],
            node.range[1],
            `/*@htfield ${node.key.name}: ${type}*/`
          );
        }
      });
      return {code: s.toString(), map: null};
    },
  };
}

// Builtins whose typed-mode declarations lack members React uses. Read through
// `globalThis` they are `any`.
const untypedGlobals = new Set([
  'Object',
  'Array',
  'Symbol',
  'Map',
  'Set',
  'WeakMap',
  'WeakSet',
  'Promise',
  'Reflect',
  'Math',
]);

function restoreMarkers(code) {
  return code
    .replace(/\/\*@ht:([^*]+)\*\/\s*([A-Za-z_$][\w$]*)/g, '$2: $1')
    .replace(/\)\s*\/\*@htr:([^*]+)\*\/\s*\{/g, '): $1 {');
}

function collectAssignedNames(fn) {
  const assigned = new Set();
  forEachNode(fn.body, node => {
    if (node.type === 'AssignmentExpression') {
      if (node.left.type === 'Identifier') {
        assigned.add(node.left.name);
      }
    } else if (node.type === 'UpdateExpression') {
      if (node.argument.type === 'Identifier') {
        assigned.add(node.argument.name);
      }
    } else if (
      node.type === 'ForInStatement' ||
      node.type === 'ForOfStatement'
    ) {
      if (node.left.type === 'Identifier') {
        assigned.add(node.left.name);
      }
    }
  });
  return assigned;
}

function rewriteForTypedMode(code) {
  code = restoreMarkers(code);
  const ast = parse(code, {flow: 'all', sourceType: 'script'});
  const s = new MagicString(code);

  // Names declared anywhere in the bundle shadow the builtins above.
  const declared = new Set();
  forEachNode(ast, node => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      declared.add(node.id.name);
    } else if (
      (node.type === 'FunctionDeclaration' ||
        node.type === 'ClassDeclaration') &&
      node.id
    ) {
      declared.add(node.id.name);
    }
    if (isFunction(node)) {
      for (const param of node.params) {
        if (param.type === 'Identifier') {
          declared.add(param.name);
        }
      }
    }
  });

  // Typed mode checks the number of arguments of every call to a known
  // function. JavaScript callers often leave out trailing arguments (for
  // example parameters only used in DEV) or pass extra ones. Pad the calls with
  // `undefined` and add unused parameters, and keep padded parameters untyped.
  const functionsByName = new Map();
  forEachNode(ast, node => {
    if (node.type === 'FunctionDeclaration' && node.id) {
      const list = functionsByName.get(node.id.name) ?? [];
      list.push(node);
      functionsByName.set(node.id.name, list);
    }
  });
  const minArgs = new Map();
  const maxArgs = new Map();
  forEachNode(ast, node => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const fns = functionsByName.get(node.callee.name);
      if (fns === undefined || fns.length !== 1) {
        return;
      }
      if (node.arguments.some(arg => arg.type === 'SpreadElement')) {
        return;
      }
      const fn = fns[0];
      const count = node.arguments.length;
      minArgs.set(fn, Math.min(minArgs.get(fn) ?? Infinity, count));
      maxArgs.set(fn, Math.max(maxArgs.get(fn) ?? 0, count));
      const required = fn.params.findIndex(
        param => param.type !== 'Identifier'
      );
      const paramCount = required === -1 ? fn.params.length : required;
      if (count < paramCount) {
        const padding = ', undefined'.repeat(paramCount - count);
        const closing = node.range[1] - 1;
        s.appendLeft(closing, count === 0 ? padding.slice(2) : padding);
      }
    }
  });
  for (const [fn, min] of minArgs) {
    fn.params.forEach((param, index) => {
      if (
        index >= min &&
        param.type === 'Identifier' &&
        param.typeAnnotation != null
      ) {
        s.remove(param.typeAnnotation.range[0], param.typeAnnotation.range[1]);
      }
    });
    const max = maxArgs.get(fn);
    const hasRest = fn.params.some(param => param.type === 'RestElement');
    if (!hasRest && max > fn.params.length) {
      const extra = [];
      for (let i = fn.params.length; i < max; i++) {
        extra.push('$unused' + i);
      }
      const insertAt =
        fn.params.length > 0
          ? fn.params[fn.params.length - 1].range[1]
          : fn.id.range[1] + code.slice(fn.id.range[1]).indexOf('(') + 1;
      s.appendLeft(
        insertAt,
        (fn.params.length > 0 ? ', ' : '') + extra.join(', ')
      );
    }
  }

  const assignedStack = [collectAssignedNames({body: ast})];
  forEachNode(ast, function visit(node, parent) {
    if (isFunction(node)) {
      assignedStack.push(collectAssignedNames(node));
      forEachNode(node.body, visit, node);
      assignedStack.pop();
      return false;
    }
    switch (node.type) {
      case 'ClassBody': {
        // Keep the declared fields the constructor assigns.
        const ctor = node.body.find(
          member =>
            member.type === 'MethodDefinition' && member.kind === 'constructor'
        );
        const ctorText = ctor ? code.slice(ctor.range[0], ctor.range[1]) : '';
        const text = code.slice(node.range[0], node.range[1]);
        const fieldRe = /\/\*@htfield ([\w$]+): ([^*]+)\*\//g;
        let match;
        while ((match = fieldRe.exec(text)) !== null) {
          const start = node.range[0] + match.index;
          const end = start + match[0].length;
          if (ctorText.includes('this.' + match[1] + ' =')) {
            s.overwrite(start, end, `${match[1]}: ${match[2]};`);
          } else {
            s.remove(start, end);
          }
        }
        break;
      }
      case 'VariableDeclaration': {
        if (node.kind === 'const') {
          // `const f = Math.clz32 ? Math.clz32 : fallback` would get a union
          // type typed mode cannot call.
          for (const declarator of node.declarations) {
            if (
              declarator.id.type === 'Identifier' &&
              declarator.id.typeAnnotation == null &&
              declarator.init != null &&
              (declarator.init.type === 'ConditionalExpression' ||
                declarator.init.type === 'LogicalExpression')
            ) {
              s.appendLeft(declarator.id.range[1], ': any');
            }
          }
          break;
        }
        const assigned = assignedStack[assignedStack.length - 1];
        for (const declarator of node.declarations) {
          if (
            declarator.id.type === 'Identifier' &&
            declarator.id.typeAnnotation == null &&
            (declarator.init == null ||
              isFunction(declarator.init) ||
              assigned.has(declarator.id.name))
          ) {
            s.appendLeft(declarator.id.range[1], ': any');
          }
        }
        break;
      }
      case 'BinaryExpression': {
        // Typed mode does not concatenate strings and numbers.
        if (node.operator === '+') {
          const isString = operand =>
            (operand.type === 'Literal' && typeof operand.value === 'string') ||
            operand.type === 'TemplateLiteral' ||
            (operand.type === 'BinaryExpression' &&
              operand.operator === '+' &&
              (isString(operand.left) || isString(operand.right)));
          const widen = operand => {
            if (
              operand.type !== 'Literal' &&
              operand.type !== 'TemplateLiteral'
            ) {
              s.appendLeft(operand.range[0], '(');
              s.appendLeft(operand.range[1], ': any)');
            }
          };
          if (isString(node.left)) {
            widen(node.right);
          } else if (isString(node.right)) {
            widen(node.left);
          }
        }
        break;
      }
      case 'CallExpression': {
        if (
          node.callee.type === 'Identifier' &&
          node.callee.name.startsWith('__hermesCast_')
        ) {
          const type = node.callee.name.slice('__hermesCast_'.length);
          const argument = node.arguments[0];
          s.overwrite(node.range[0], argument.range[0], '(');
          s.overwrite(argument.range[1], node.range[1], `: ?${type})`);
        }
        break;
      }
      case 'MemberExpression': {
        // Typed functions have no `bind`, `call` or `apply`.
        if (
          node.object.type === 'Identifier' &&
          functionsByName.has(node.object.name) &&
          !node.computed &&
          node.property.type === 'Identifier' &&
          (node.property.name === 'bind' ||
            node.property.name === 'call' ||
            node.property.name === 'apply')
        ) {
          s.prependRight(node.object.range[0], '(');
          s.appendLeft(node.object.range[1], ': any)');
        }
        break;
      }
      case 'ObjectExpression': {
        // Typed mode seals object literals, even ones cast to `any`. React
        // adds and replaces properties on many of them. A literal with an
        // explicit prototype stays an ordinary object.
        s.appendLeft(
          node.range[0] + 1,
          node.properties.length > 0
            ? '__proto__: ObjectPrototype, '
            : '__proto__: ObjectPrototype'
        );
        break;
      }
      case 'NewExpression': {
        // Only classes can be constructed in typed mode.
        if (
          node.callee.type === 'Identifier' &&
          functionsByName.has(node.callee.name)
        ) {
          s.prependRight(node.callee.range[0], '(');
          s.appendLeft(node.callee.range[1], ': any)');
        }
        break;
      }
      case 'ArrayExpression': {
        // Typed mode turns array literals into typed arrays that cannot grow
        // by index and have no iteration. Build ordinary arrays.
        s.overwrite(node.range[0], node.range[0] + 1, 'globalThis.Array.of(');
        s.overwrite(node.range[1] - 1, node.range[1], ')');
        break;
      }
      case 'Identifier': {
        if (
          untypedGlobals.has(node.name) &&
          !declared.has(node.name) &&
          parent !== null &&
          !(
            parent.type === 'MemberExpression' &&
            parent.property === node &&
            !parent.computed
          ) &&
          !(
            parent.type === 'Property' &&
            parent.key === node &&
            !parent.computed
          )
        ) {
          s.prependRight(node.range[0], 'globalThis.');
        }
        break;
      }
    }
  });

  const prototypeDeclaration =
    'var ObjectPrototype: any = globalThis.Object.prototype;\n';
  const useStrict = /^\s*(['"])use strict\1;?\n?/.exec(code);
  if (useStrict !== null) {
    s.appendLeft(useStrict[0].length, prototypeDeclaration);
  } else {
    s.prepend(prototypeDeclaration);
  }
  return s.toString();
}

function hermesTypedOutput() {
  return {
    name: 'hermes-typed-output',
    renderChunk(code) {
      return {code: rewriteForTypedMode(code), map: null};
    },
  };
}

module.exports = {
  hermesTypedAnnotations,
  hermesTypedOutput,
  rewriteForTypedMode,
  translateType,
};
