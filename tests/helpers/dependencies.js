'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parse } = require('@babel/parser');
const traverse = require('@babel/traverse').default;

const portable = (file) => file.replaceAll('\\', '/');

function staticRequest(argument) {
    if (argument?.type === 'StringLiteral') {
        return argument.value;
    }
    if (argument?.type === 'TemplateLiteral' && argument.expressions.length === 0) {
        return argument.quasis[0].value.cooked;
    }
}

// Resolve from the importing file so directory indexes, package main and
// self-references through exports follow CommonJS without loading the target.
function dependencies(root, file, packageName) {
    const filename = path.join(root, file);
    const resolve = createRequire(filename).resolve;
    const ast = parse(fs.readFileSync(filename, 'utf8'), { sourceType: 'commonjs', sourceFilename: file });
    const edges = [];
    traverse(ast, {
        CallExpression({ node, scope }) {
            if (node.callee.type !== 'Identifier' || node.callee.name !== 'require' || scope.hasBinding('require')) {
                return;
            }
            const literal = staticRequest(node.arguments[0]);
            if (!literal) {
                return;
            }
            const request = portable(literal);
            if (!/^\.{1,2}(\/|$)/.test(request) && request !== packageName && !request.startsWith(packageName + '/')) {
                return;
            }
            const { line, column } = node.loc.start;
            const location = `${file}:${line}:${column + 1}`;
            try {
                edges.push({ location, target: portable(path.relative(root, resolve(request))) });
            } catch (error) {
                throw new Error(`${location} cannot resolve ${request}: ${error.message}`, { cause: error });
            }
        },
    });
    return edges;
}

/**
 * Follow local dependencies from every library module, including unused ones.
 * The active path stores import sites so a back edge can show the exact cycle.
 * @param {string} root Absolute package directory.
 * @returns {string[]} Boundary violations and cycles, with one-based locations.
 */
function architectureViolations(root) {
    const { name } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const files = fs.globSync(['src/**/*.js', 'bin/**/*.js'], {
        cwd: root,
        exclude: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.cache/**', 'src/tools/viewer/client/**'],
    });
    const sources = new Set(files.map(portable));
    const library = [...sources].filter((file) => file.startsWith('src/lib/')).sort();
    if (!library.length) {
        throw new Error('No JavaScript sources found under src/lib');
    }
    const visited = new Set();
    const active = new Map();
    const chain = [];
    const problems = [];

    function visit(file) {
        if (visited.has(file)) {
            return;
        }
        active.set(file, chain.length);
        for (const { location, target } of dependencies(root, file, name)) {
            if (!sources.has(target)) {
                continue;
            }
            chain.push(location);
            if (target === 'src/index.js' || /^(bin|src\/tools|src\/public)\//.test(target)) {
                problems.push(`Forbidden dependency: ${chain.join(' -> ')} -> ${target}`);
            } else if (active.has(target)) {
                problems.push(`Cycle: ${chain.slice(active.get(target)).join(' -> ')} -> ${target}`);
            } else {
                visit(target);
            }
            chain.pop();
        }
        active.delete(file);
        visited.add(file);
    }

    for (const file of library) {
        visit(file);
    }
    return problems;
}

module.exports = { architectureViolations };
