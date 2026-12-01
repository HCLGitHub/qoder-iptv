// 构建产物兼容门禁：基线 Chrome 79（vite build.target 与 webOS 6 对齐）。
// 语法降级由 esbuild 负责，这里只查 API / CSS 特性有没有越过基线。
// Run: npm run check:compat（需先 npm run build）
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const acorn = createRequire(require.resolve('@webos-tools/cli/package.json'))('acorn');

// 可选参数：产物目录（默认 ../dist），便于用假产物自测门禁
const distRoot = resolve(process.argv[2] || fileURLToPath(new URL('../dist/', import.meta.url)));
const dist = pathToFileURL(distRoot).href + '/';
const errors = [];
const rel = (name) => 'dist/' + name;
const fail = (msg) => errors.push(msg);

// 全局函数调用：Chrome 79 之后才有。用无原型对象，避免 toString 等方法名误命中
const GLOBAL_CALLS = Object.assign(Object.create(null), {
  structuredClone: 98,
  reportError: 95
});

// 具名对象上的成员（调用或取值都查）：'对象.属性' -> 起始版本
const NAMED_MEMBERS = Object.assign(Object.create(null), {
  'Object.hasOwn': 93,
  'Object.groupBy': 117,
  'Map.groupBy': 117,
  'Promise.any': 85,
  'AbortSignal.timeout': 103,
  'AbortSignal.any': 116,
  'navigator.userAgentData': 90,
  'navigator.wakeLock': 84,
  'window.showOpenFilePicker': 86,
  'window.showSaveFilePicker': 86,
  'window.showDirectoryPicker': 86,
  'scheduler.postTask': 94,
  'Intl.Segmenter': 87,
  'Intl.DisplayNames': 81
});

// 方法名调用：只看 callee，名称过于通用的不列
const METHOD_CALLS = Object.assign(Object.create(null), {
  at: 92,
  findLast: 97,
  findLastIndex: 97,
  replaceAll: 85,
  replaceChildren: 86,
  toSorted: 110,
  toReversed: 110,
  toSpliced: 110,
  groupBy: 117,
  randomUUID: 92,
  requestVideoFrameCallback: 83,
  showPicker: 99,
  setPositionState: 81,
  getScreenDetails: 100
});

// 正则运行时标志：d(90) / v(112)；lookbehind(62)、命名组(64)、\p{}(64) 基线内
const REGEXP_FLAGS = Object.assign(Object.create(null), { d: 90, v: 112 });

function lineAt(code, pos) {
  return code.slice(0, pos).split('\n').length;
}

function snippet(code, pos) {
  return code.slice(Math.max(0, pos - 40), pos + 60).replace(/\s+/g, ' ');
}

function walk(node, cb, stack = []) {
  if (!node || typeof node.type !== 'string') return;
  cb(node, stack);
  stack.push(node);
  for (const key in node) {
    const v = node[key];
    if (Array.isArray(v)) v.forEach((n) => walk(n, cb, stack));
    else if (v && typeof v.type === 'string') walk(v, cb, stack);
  }
  stack.pop();
}

const isFunction = (n) => n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression'
  || n.type === 'ArrowFunctionExpression';

// 节点是否落在 try { ... } 里：API 缺失抛出的 TypeError 会被 catch 兜住
function insideTry(ancestors, node) {
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i];
    if (isFunction(a)) return false;
    if (a.type === 'TryStatement' && a.block && node.start >= a.block.start && node.end <= a.block.end) return true;
  }
  return false;
}

function mentionTypeofIn(node, prop) {
  let hit = false;
  walk(node, (n) => {
    if (hit) return;
    if (n.type === 'UnaryExpression' && n.operator === 'typeof') {
      const arg = n.argument;
      if (arg.type === 'MemberExpression' && !arg.computed && arg.property.type === 'Identifier'
        && arg.property.name === prop) hit = true;
      if (arg.type === 'Identifier' && arg.name === prop) hit = true;
    }
  });
  return hit;
}

// if (typeof x.prop === 'function') { x.prop(...) } 之类的存在性守卫：调用只在支持时才发生
function guardedByTypeof(ancestors, node, prop) {
  const within = (range) => range && node.start >= range.start && node.end <= range.end;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const a = ancestors[i];
    if (isFunction(a)) return false;
    if (a.type === 'IfStatement' && a.test
      && (within(a.consequent) || within(a.alternate)) && mentionTypeofIn(a.test, prop)) {
      return true;
    }
    if (a.type === 'ConditionalExpression' && a.test
      && (within(a.consequent) || within(a.alternate)) && mentionTypeofIn(a.test, prop)) {
      return true;
    }
    // if (typeof x.prop === 'function') x.prop(...) 会被压缩成 typeof ... && x.prop(...)
    if (a.type === 'LogicalExpression' && within(a.right) && mentionTypeofIn(a.left, prop)) {
      return true;
    }
  }
  return false;
}

function checkJs(name, code) {
  let ast;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (e) {
    fail(rel(name) + ' 解析失败（应先由构建降级语法）：' + e.message);
    return;
  }
  const seen = new Set();
  const report = (node, ancestors, api, since, prop) => {
    if (prop && (insideTry(ancestors, node) || guardedByTypeof(ancestors, node, prop))) return;
    const at = lineAt(code, node.start);
    const id = at + '|' + api;
    if (seen.has(id)) return;
    seen.add(id);
    fail(rel(name) + ':' + at + ' 使用 ' + api + '（Chrome ' + since + '+）：' + snippet(code, node.start));
  };
  walk(ast, (n, ancestors) => {
    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      const callee = n.callee;
      if (callee.type === 'Identifier' && GLOBAL_CALLS[callee.name]) {
        report(callee, ancestors, callee.name + '()', GLOBAL_CALLS[callee.name], callee.name);
      }
      if (callee.type === 'MemberExpression' && !callee.computed && callee.property.type === 'Identifier') {
        const prop = callee.property.name;
        const obj = callee.object;
        const objName = obj.type === 'Identifier' ? obj.name : '';
        if (objName && NAMED_MEMBERS[objName + '.' + prop]) {
          report(callee.property, ancestors, objName + '.' + prop, NAMED_MEMBERS[objName + '.' + prop], prop);
        }
        if (METHOD_CALLS[prop]) report(callee.property, ancestors, '调用 .' + prop + '()', METHOD_CALLS[prop], prop);
      }
      // RegExp('x', 'd') 这种动态写法
      if (callee.type === 'Identifier' && callee.name === 'RegExp' && n.arguments[1]
        && n.arguments[1].type === 'Literal' && typeof n.arguments[1].value === 'string') {
        for (const flag of Object.keys(REGEXP_FLAGS)) {
          if (n.arguments[1].value.includes(flag)) report(n, ancestors, 'RegExp 标志 ' + flag, REGEXP_FLAGS[flag]);
        }
      }
    } else if (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier') {
      const objName = n.object.type === 'Identifier' ? n.object.name : '';
      const key = objName + '.' + n.property.name;
      if (objName && NAMED_MEMBERS[key]) {
        report(n.property, ancestors, key, NAMED_MEMBERS[key], n.property.name);
      }
    } else if (n.type === 'RegExpLiteral') {
      // 字面量正则的 flags 在 acorn 里是字符串，取不到原文位置就按整行报
      for (const flag of Object.keys(REGEXP_FLAGS)) {
        if ((n.flags || '').includes(flag)) report(n, ancestors, '/' + n.pattern + '/' + n.flags + ' 标志 ' + flag, REGEXP_FLAGS[flag]);
      }
    }
  });
}

// 基线 79 之后才可用的 CSS 特性（grid/sticky/clamp/8 位十六进制等 79 及以前已支持，不列）
const CSS_RULES = [
  [/(^|[;{])\s*(row-|column-)?gap\s*:/, 'gap（Chrome 84 起 flex 才支持）', 84],
  [/\b(aspect-ratio|inset)\s*:/, 'aspect-ratio/inset（87/88）', 87],
  [/:(is|where|focus-visible|has|modal)(\(|\b)/, ':is/:where/:focus-visible/:has（86/105）', 86],
  [/(^|[;{\s])overflow\s*:\s*clip/, 'overflow: clip（90）', 90],
  [/(^|[^-\w])(dvh|dvw|svh|svw|lvh|lvw)\b/, '动态/小视口单位（108）', 108],
  [/content-visibility\s*:/, 'content-visibility（85）', 85],
  [/color-mix\(/, 'color-mix（111）', 111],
  [/light-dark\(/, 'light-dark（123）', 123],
  [/scrollbar-(width|color)\s*:/, 'scrollbar-width/color（121）', 121],
  [/text-wrap\s*:\s*(balance|pretty)/, 'text-wrap: balance/pretty（114）', 114],
  [/@container\b/, '@container（105）', 105],
  [/@layer\b/, '@layer（99）', 99],
  [/\bsubgrid\b/, 'subgrid（117）', 117]
];

function checkCss(name, css) {
  for (const [re, what] of CSS_RULES) {
    const m = css.match(re);
    if (m) fail(rel(name) + ' 含 ' + what + '：' + snippet(css, m.index));
  }
}

if (!existsSync(new URL('assets/', dist))) {
  console.error('dist/assets 不存在，先运行 npm run build');
  process.exit(1);
}

const html = readFileSync(new URL('index.html', dist), 'utf8');
if (/type=["']?module/i.test(html)) fail('index.html 仍有 type=module 脚本');
if (/modulepreload/i.test(html)) fail('index.html 仍有 modulepreload');
if (!/<script[^>]+src=["']?\.\/assets\/index-[^"' >]+\.js/.test(html)) fail('index.html 找不到主脚本');

const assets = readdirSync(new URL('assets/', dist));
for (const name of assets.filter((n) => n.endsWith('.js'))) {
  checkJs(join('assets', name), readFileSync(new URL(join('assets', name), dist), 'utf8'));
}
for (const name of assets.filter((n) => n.endsWith('.css'))) {
  checkCss(join('assets', name), readFileSync(new URL(join('assets', name), dist), 'utf8'));
}

if (errors.length) {
  console.error('兼容检查未通过（基线 Chrome 79）：\n- ' + errors.join('\n- '));
  process.exit(1);
}
console.log('兼容检查通过（Chrome 79）：' + assets.join(', '));
