// Lists every setting of Settings for the build, read from the calls that draw them, so that Settings can tell the user
// which are new. It fails on a setting it cannot name, rather than leave it out.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ARCHIVE_DETAIL_ITEMS, ARCHIVE_TITLE_ITEMS, BULK_ACTIONS, ROW_ITEMS, ROW_REASON, TASK_ACTION_IDS, TOOLBAR_ITEMS } from './src/protocol.ts';
import { SETTING_NOTES } from './src/setting-notes.ts';

// Lists whose items are settings too. Their rows have the item as `data-element`.
const ITEMS = [['actions', 'Tasks', [...ROW_ITEMS, ROW_REASON, ...TASK_ACTION_IDS, 'unmark']], ['actions', 'Archive', [...ARCHIVE_TITLE_ITEMS, ...ARCHIVE_DETAIL_ITEMS]],
  ['actions', 'Status', ['statuses']], ['actions', 'Multi-select', BULK_ACTIONS], ['editor', 'Input corner and toolbar', TOOLBAR_ITEMS]];

/** @returns {import('./src/new-settings.ts').ListedSetting[]} */
export function settingsList(code = readFileSync(new URL('src/renderer.ts', import.meta.url), 'utf8'), notes = SETTING_NOTES) {
  const source = ts.createSourceFile('renderer.ts', code, ts.ScriptTarget.Latest, true), calls = new Map(), functions = new Map();
  const fail = (node, why) => { throw new Error(`renderer.ts:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${why}: ${node.getText().slice(0, 80)}. See electron/settings-list.mjs.`); };
  const plain = node => node && (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) ? plain(node.expression) : node;
  const inside = (node, found) => { let at = node.parent; while (at && !found(at)) at = at.parent; return at; };
  (function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name && node.parent === source) functions.set(node.name.text, node);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) calls.set(node.expression.text, [...calls.get(node.expression.text) ?? [], node]);
    ts.forEachChild(node, visit);
  })(source);
  /** The variable or parameter a name stands for: the nearest one around it. */
  const declared = name => {
    for (let at = name.parent; at; at = at.parent) {
      const found = (ts.isFunctionLike(at) ? at.parameters : ts.isBlock(at) || ts.isSourceFile(at) ? at.statements.filter(ts.isVariableStatement).flatMap(line => line.declarationList.declarations) : [])
        .find(one => ts.isIdentifier(one.name) && one.name.text === name.text);
      if (found) return found;
    }
  };
  /** Every text an argument can be. */
  const texts = given => {
    const node = plain(given);
    if (node && ts.isStringLiteralLike(node)) return [node.text];
    const object = node && ts.isElementAccessExpression(node) && ts.isIdentifier(node.expression) && plain(declared(node.expression)?.initializer);
    if (object && ts.isObjectLiteralExpression(object)) return object.properties.flatMap(one => texts(one.initializer));
    const from = node && ts.isIdentifier(node) && declared(node);
    if (from && ts.isParameter(from)) {
      // A helper that draws several settings: what it is called with.
      const helper = from.parent.parent, name = ts.isVariableDeclaration(helper) && helper.name.getText(), at = from.parent.parameters.indexOf(from);
      const uses = (calls.get(name) ?? []).filter(call => declared(call.expression) === helper);
      if (uses.length) return uses.flatMap(call => texts(call.arguments[at]));
    }
    // What a watcher script declares is not a setting of Pinote.
    if (from && from.initializer?.getText().includes('${param.label}')) return [];
    return fail(given, 'The text cannot be read');
  };
  const builders = new Map(), tabs = plain(source.statements.filter(ts.isVariableStatement).flatMap(line => line.declarationList.declarations).find(one => one.name.getText() === 'settingsTabs')?.initializer);
  for (const { elements } of tabs.elements) builders.set(elements[3].getText(), elements[0].text);
  /** The tabs that call the function a node is in. */
  const tabsOf = (node, seen = []) => {
    const name = inside(node, at => at.parent === source)?.name?.getText();
    if (builders.has(name)) return [builders.get(name)];
    if (!functions.has(name) || seen.includes(name)) return [];
    return [...new Set((calls.get(name) ?? []).flatMap(call => tabsOf(call, [...seen, name])))];
  };
  const list = [];
  for (const call of calls.get('settingRow') ?? []) {
    const [label, given] = call.arguments, of = tabsOf(call);
    if (!of.length) fail(call, 'No tab of Settings draws this row');
    // `X.box`, with X from `segmented`: a button group.
    const control = plain(given), group = ts.isPropertyAccessExpression(control) && ts.isIdentifier(control.expression) && plain(declared(control.expression)?.initializer);
    const options = group && ts.isCallExpression(group) && group.expression.getText() === 'segmented' && plain(group.arguments[2]);
    if (options && !ts.isArrayLiteralExpression(options)) fail(options, 'The choices cannot be read');
    const choices = options ? options.elements.flatMap(choice => texts(plain(choice).elements[1])) : undefined;
    const title = inside(call, at => ts.isCallExpression(at) && at.expression.getText() === 'settingSection')?.arguments[0];
    for (const tab of of) for (const name of texts(label)) if (name) list.push({ id: `${tab}/${name}`, tab, name, ...choices && { choices }, section: title && ts.isStringLiteralLike(title) ? title.text : undefined });
  }
  // The section is only part of an id where a tab has the name twice.
  const twice = list.filter(one => list.some(other => other !== one && other.id === one.id));
  const unplaced = twice.find(({ section }) => !section);
  if (unplaced) throw new Error(`Two settings are named ${unplaced.id}. Give one another name, or draw both in a settingSection.`);
  for (const one of list) if (twice.includes(one)) one.id = `${one.tab}/${one.section}/${one.name}`; else delete one.section;
  for (const [tab, section, items] of ITEMS) for (const item of items) list.push({ id: `${tab}/${section}/#${item}`, tab, section, item });
  for (const { id } of list) if (list.filter(other => other.id === id).length > 1) throw new Error(`Two settings are named ${id}. Give one another name.`);
  for (const [id, note] of Object.entries(notes)) {
    const one = list.find(other => other.id === id);
    if (!one) throw new Error(`src/setting-notes.ts names ${id}, which is not a setting.`);
    Object.assign(one, note);
  }
  return list;
}
