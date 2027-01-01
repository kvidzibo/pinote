import { getAgentDir } from "./config-path.js";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseFieldWatchers, watcherEntries, type FieldWatcherConfig } from "./field-watchers.ts";
import { fieldTypes, formatPlaceholders, type FieldType } from "./field-values.ts";

export const defaultHandoffPrompt = "Read the current Pinote task. Summarize your understanding, but don’t start work yet.";
export function parseHandoffPrompt(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(value)) {
    throw new Error("handoffPrompt in pi-note.json must be a nonblank string without control characters (except tabs/newlines).");
  }
  return value;
}
/** Whether a Pi pane sharing its Kitty tab with another task's pane moves to a new tab when it selects a task. */
export function parseKittyOneTaskPerTab(root: Record<string, unknown>): boolean {
  const value = Object.hasOwn(root, "kittyOneTaskPerTab") ? root.kittyOneTaskPerTab : false;
  if (typeof value !== "boolean") throw new Error("kittyOneTaskPerTab in pi-note.json must be true or false.");
  return value;
}
/** What Pi does after you complete its selected task from Pinote: stay, exit, or exit and close its Kitty pane. */
export const taskCompletionActions = ["keep-open", "close-pi", "close-pane"] as const;
export type TaskCompletionAction = typeof taskCompletionActions[number];
export function parseTaskCompletion(root: Record<string, unknown>): TaskCompletionAction {
  const value = Object.hasOwn(root, "onTaskComplete") ? root.onTaskComplete : "close-pi";
  if (!taskCompletionActions.includes(value as TaskCompletionAction)) throw new Error(`onTaskComplete in pi-note.json must be one of ${taskCompletionActions.join(", ")}.`);
  return value as TaskCompletionAction;
}
/** Whether `pinote done` and `pinote agent done` work from an agent's shell. The CLI reads this key itself. */
export function parseAgentsCompleteTasks(root: Record<string, unknown>): boolean {
  const value = Object.hasOwn(root, "agentsCompleteTasks") ? root.agentsCompleteTasks : false;
  if (typeof value !== "boolean") throw new Error("agentsCompleteTasks in pi-note.json must be true or false.");
  return value;
}
export type AgentInterface = "cli" | "tools";
export function parseAgentInterface(root: Record<string, unknown>): AgentInterface {
  const value = Object.hasOwn(root, "agentInterface") ? root.agentInterface : "cli";
  if (value !== "cli" && value !== "tools") throw new Error("agentInterface in pi-note.json must be cli or tools.");
  return value;
}
/** Whether model requests retain all Pinote snapshots still in context, or just the latest. */
export function parseTaskContextUpdates(root: Record<string, unknown>): "append-only" | "latest-only" {
  const value = Object.hasOwn(root, "taskContextUpdates") ? root.taskContextUpdates : "append-only";
  if (value !== "append-only" && value !== "latest-only") throw new Error("taskContextUpdates in pi-note.json must be append-only or latest-only.");
  return value;
}
function parseEndings(value: unknown, key: string): string[] {
  const endings = Array.isArray(value) ? value : [value];
  if (!endings.length || endings.length > 100)
    throw new Error(`${key} in pi-note.json must be a string or an array of 1 to 100 strings.`);
  for (const ending of endings) {
    if (typeof ending !== "string" || [...ending].length > 100 || !/^\S(.*\S)?$/.test(ending))
      throw new Error(`Each ${key} in pi-note.json must be one line of 1 to 100 characters, without spaces around it.`);
  }
  return [...endings];
}
/** One rule: text saved into a task whose title has one of the endings, before Pi gives it to the agent. */
export type TaskAdditions = { endings: string[]; prepend: string; append: string };
/** `taskAdditions` is one rule or a list of them; every matching rule applies, in order. */
export function parseTaskAdditions(root: Record<string, unknown>): TaskAdditions[] {
  const value = Object.hasOwn(root, "taskAdditions") ? root.taskAdditions : [], rules = Array.isArray(value) ? value : [value];
  if (rules.length > 20 || !rules.every(object)) throw new Error("taskAdditions in pi-note.json must be an object or an array of up to 20 objects.");
  const additions = rules.map((rule) => parseTaskAddition(rule, root));
  // As much as one rule can hold: the agent's context must fit them when they cannot be saved in the task.
  if (additions.reduce((sum, { prepend, append }) => sum + [...prepend].length + [...append].length, 0) > 8000)
    throw new Error("taskAdditions text in pi-note.json takes at most 8000 characters in all rules together.");
  return additions;
}
function parseTaskAddition(value: Record<string, unknown>, root: Record<string, unknown>): TaskAdditions {
  const { endings = "?", prepend = "", append = "" } = value;
  for (const text of [prepend, append])
    if (typeof text !== "string" || [...text].length > 4000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\uD800-\uDFFF]/u.test(text))
      throw new Error("taskAdditions text in pi-note.json takes at most 4000 characters without control characters (except tabs/newlines).");
  if ((prepend as string).trim().includes("\n")) throw new Error("taskAdditions.prepend in pi-note.json must be one line.");
  const additions = { endings: parseEndings(endings, "taskAdditions.endings"), prepend: (prepend as string).trim(), append: (append as string).trim() };
  // Saved in the task, it would run as its last-line command on the next start.
  const commandPrefix = typeof root.commandPrefix === "string" && root.commandPrefix || "/";
  if ([additions.prepend, additions.append.slice(additions.append.lastIndexOf("\n") + 1)].some(line => line.startsWith(commandPrefix)))
    throw new Error("taskAdditions text in pi-note.json cannot be a command: prepend and the last line of append must not start with commandPrefix.");
  return additions;
}
/** When a launch starts a turn instead of inserting a draft. */
export const autostartModes = ["always", "title-ends-with", "text-ends-with", "title-or-text-ends-with", "any-line-ends-with", "never"] as const;
export type AutostartMode = typeof autostartModes[number];
export function parseAutostart(root: Record<string, unknown>) {
  const autostart = Object.hasOwn(root, "autostart") ? root.autostart : "text-ends-with";
  if (!autostartModes.includes(autostart as AutostartMode)) throw new Error(`autostart in pi-note.json must be one of ${autostartModes.join(", ")}.`);
  const rawSuffix = Object.hasOwn(root, "autostartSuffix") ? root.autostartSuffix : "?";
  const autostartSuffix = parseEndings(rawSuffix, "autostartSuffix");
  const autostartPrompt = Object.hasOwn(root, "autostartPrompt") ? root.autostartPrompt : "?";
  if (typeof autostartPrompt !== "string" || [...autostartPrompt].length > 4000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\uD800-\uDFFF]/u.test(autostartPrompt))
    throw new Error("autostartPrompt in pi-note.json takes at most 4000 characters without control characters (except tabs/newlines).");
  const { autostartWithoutPrompt = false, commandOnStart = false, commandPrefix = "/" } = root;
  if (typeof autostartWithoutPrompt !== "boolean") throw new Error("autostartWithoutPrompt in pi-note.json must be a boolean.");
  if (typeof commandOnStart !== "boolean") throw new Error("commandOnStart in pi-note.json must be a boolean.");
  if (typeof commandPrefix !== "string" || !/^[\p{P}\p{S}]{1,10}$/u.test(commandPrefix))
    throw new Error("commandPrefix in pi-note.json must be 1 to 10 punctuation marks or symbols.");
  return { autostart: autostart as AutostartMode, autostartSuffix, autostartPrompt, autostartWithoutPrompt, commandOnStart, commandPrefix };
}
/** Instructions sent with a watcher alert when the user wakes the agent. */
export const WATCHER_PROMPT = "Act only if the latest Pinote context message still shows this task and the reported condition is still current. Investigate and fix a failure; after a merge, do only the remaining follow-up work, if any. Stay within the existing task scope and permissions. Do not select or complete tasks, merge PRs, or bypass required approvals.";
export function parseWatcherPrompt(root: Record<string, unknown>): string {
  const value = Object.hasOwn(root, "watcherPrompt") ? root.watcherPrompt : WATCHER_PROMPT;
  if (typeof value !== "string" || !value.trim() || [...value].length > 4000 || /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\uD800-\uDFFF]/u.test(value))
    throw new Error("watcherPrompt in pi-note.json takes 1 to 4000 characters without control characters (except tabs/newlines).");
  return value;
}
/** What may start Pi on Start in Kitty, highest priority first: the first that applies wins. */
export const startSources = ["start-command", "last-line-command", "autostart"] as const;
export type StartSource = typeof startSources[number];
export function parseStartPriority(root: Record<string, unknown>): StartSource[] {
  const value = Object.hasOwn(root, "startPriority") ? root.startPriority : startSources;
  if (!Array.isArray(value) || value.length !== startSources.length || !startSources.every((source) => value.includes(source)))
    throw new Error(`startPriority in pi-note.json must list ${startSources.join(", ")} once each.`);
  return [...value];
}
export type PinoteSettings = { footer: FooterConfig; handoffPrompt: string };

export type FooterField = { name: string; label: string; link: boolean; format: string; width?: number; instructions?: string; type?: FieldType;
  taskList?: boolean; taskListIcon?: boolean; taskListSmall?: boolean;
  /** Offered by the catalog, not saved yet: agents don't maintain it. Never written. */
  preset?: true;
  /** The desktop's icon beside the field name: one of its shipped icon names. */
  icon?: string };
/** `fieldIcons` shows a field's icon instead of its label, drawn by the Pinote Icons font.
 *  `fieldsOnNewLine` starts the fields on their own line below the task title. */
export type FooterConfig = { titleWidth: number; fieldWidth: number; maxFields: number; fields: FooterField[] | null; bar?: string[] | null; fieldIcons?: boolean; fieldsOnNewLine?: boolean };
export const defaultFooterConfig: FooterConfig = { titleWidth: 60, fieldWidth: 60, maxFields: 4, fields: null, bar: null };
export const defaultFooterField = (name: string): FooterField => ({
  name, label: name, link: true, format: name === "PR" || name === "PRs" ? "#<number>" : "<value>",
});
export const defaultFieldInstructions = (name: string): string => name === "Worktrees"
  ? "Append each worktree root right after choosing or creating it for this task."
  : name === "PRs" || name === "PR"
    ? "Append each PR URL right after creating it."
    : "";
export const defaultFieldPresets = (): FooterField[] => ["Worktrees", "PRs"].map((name) => ({
  ...defaultFooterField(name), preset: true, instructions: defaultFieldInstructions(name),
}));
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const width = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 3 && Number(value) <= 1000;
const safeText = (value: unknown): value is string => typeof value === "string" && !/[\x00-\x1f\x7f-\x9f]/u.test(value);

export function parseFooterConfig(value: unknown): FooterConfig {
  if (!object(value)) throw new Error("expected an object");
  if (value.footer === undefined) return { ...defaultFooterConfig };
  if (!object(value.footer)) throw new Error("footer must be an object");
  const footer = value.footer;
  for (const key of ["titleWidth", "fieldWidth"] as const) {
    if (footer[key] !== undefined && !width(footer[key])) throw new Error(`${key} must be an integer from 3 to 1000`);
  }
  if (footer.maxFields !== undefined &&
      (!Number.isInteger(footer.maxFields) || Number(footer.maxFields) < 0 || Number(footer.maxFields) > 64)) {
    throw new Error("maxFields must be an integer from 0 to 64");
  }
  if (footer.fieldIcons !== undefined && typeof footer.fieldIcons !== "boolean") throw new Error("fieldIcons must be a boolean");
  if (footer.fieldsOnNewLine !== undefined && typeof footer.fieldsOnNewLine !== "boolean") throw new Error("fieldsOnNewLine must be a boolean");
  let fields: FooterField[] | null = null;
  if (footer.fields !== undefined && footer.fields !== null) {
    if (!Array.isArray(footer.fields) || footer.fields.length > 64) throw new Error("fields must be null or an array of at most 64 fields");
    const seen = new Set<string>();
    fields = footer.fields.map((entry): FooterField => {
      const field = typeof entry === "string" ? { name: entry } : entry;
      if (!object(field)) throw new Error("each field needs a name");
      // Accept the original {label: name, width} form as well as explicit names.
      const source = field.name === undefined ? field.label : field.name;
      if (!safeText(source)) throw new Error("invalid field name");
      const name = source.normalize("NFC").trim();
      if (!name || [...name].length > 64 || name === "Bar") throw new Error("invalid field name");
      if (seen.has(name)) throw new Error("duplicate field name");
      seen.add(name);
      const label = field.name === undefined ? name : field.label === undefined ? name : field.label;
      const format = field.format === undefined ? defaultFooterField(name).format : field.format;
      if (!safeText(label) || [...label].length > 64) throw new Error("invalid display label");
      const tokens = formatPlaceholders(name);
      if (!safeText(format) || format.length > 4096 || format.match(/<[^>]*>/gu)?.some(token => !tokens.includes(token))) {
        throw new Error(`format supports only ${tokens.join(", ")}`);
      }
      // Removed settings that kept a field from agents: refuse them, so nothing is sent until the user decides.
      const removed = ["internal", "disabled", "enabled"].find((key) => field[key] !== undefined && field[key] !== (key === "enabled"));
      if (removed) throw new Error(`Field ${JSON.stringify(name)} in pi-note.json uses "${removed}": ${JSON.stringify(field[removed])}, which is no longer supported. Agents see every field and maintain those with instructions. Delete that setting or the field.`);
      if (field.instructions !== undefined && (typeof field.instructions !== "string" || field.instructions.length > 4096 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(field.instructions))) throw new Error("instructions must be at most 4096 characters without control characters (except tabs/newlines)");
      if (field.link !== undefined && typeof field.link !== "boolean") throw new Error("link must be a boolean");
      // Settings saved by earlier versions: a choice or checkbox value is plain text.
      const type = field.type === "choice" || field.type === "checkbox" ? "text" : field.type;
      if (type !== undefined && !fieldTypes.includes(type as FieldType)) throw new Error("type must be text, list or unique-list");
      for (const key of ["taskList", "taskListIcon", "taskListSmall"]) {
        if (field[key] !== undefined && typeof field[key] !== "boolean") throw new Error(`${key} must be a boolean`);
      }
      if (field.icon !== undefined && (typeof field.icon !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(field.icon) || field.icon.length > 64)) throw new Error("icon must be an icon name: lowercase letters, digits and hyphens, at most 64 characters");
      if (field.width !== undefined && !width(field.width)) throw new Error("field width must be an integer from 3 to 1000");
      return { name, label,
        ...(field.instructions === undefined ? {} : { instructions: field.instructions as string }), link: field.link as boolean | undefined ?? true, format,
        ...(field.width === undefined ? {} : { width: field.width as number }),
        ...(type === undefined ? {} : { type: type as FieldType }),
        ...(field.taskList === undefined ? {} : { taskList: field.taskList as boolean }),
        ...(field.taskListIcon === undefined ? {} : { taskListIcon: field.taskListIcon as boolean }),
        ...(field.taskListSmall === undefined ? {} : { taskListSmall: field.taskListSmall as boolean }),
        ...(field.icon === undefined ? {} : { icon: field.icon as string }) };
    });
  }
  let bar: string[] | null = null;
  if (footer.bar !== undefined && footer.bar !== null) {
    if (!Array.isArray(footer.bar) || footer.bar.length > 64) throw new Error("bar must be null or an array of at most 64 field names");
    const seen = new Set<string>();
    bar = footer.bar.map((entry) => {
      if (!safeText(entry)) throw new Error("invalid field name");
      const name = entry.normalize("NFC").trim();
      if (!name || [...name].length > 64 || name === "Bar") throw new Error("invalid field name");
      const normalized = name === "PR" ? "PRs" : name;
      if (seen.has(normalized)) throw new Error("duplicate field name");
      seen.add(normalized);
      return normalized;
    });
  }
  return {
    titleWidth: footer.titleWidth as number | undefined ?? defaultFooterConfig.titleWidth,
    fieldWidth: footer.fieldWidth as number | undefined ?? defaultFooterConfig.fieldWidth,
    maxFields: footer.maxFields as number | undefined ?? defaultFooterConfig.maxFields, fields, bar,
    ...(footer.fieldIcons === undefined ? {} : { fieldIcons: footer.fieldIcons as boolean }),
    ...(footer.fieldsOnNewLine === undefined ? {} : { fieldsOnNewLine: footer.fieldsOnNewLine as boolean }),
  };
}

function readRaw(): string | null {
  try { return readFileSync(join(getAgentDir(), "pi-note.json"), "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
export function readConfigDocument() {
  const raw = readRaw();
  let value: unknown = {};
  if (raw !== null) {
    try { value = JSON.parse(raw); } catch { throw new Error("Invalid JSON in pi-note.json."); }
  }
  if (!object(value)) throw new Error("expected an object");
  return { raw, value };
}
export function readFooterDocument() {
  const { raw, value } = readConfigDocument();
  return { raw, config: parseFooterConfig(value) };
}
export function loadFooterConfig(warn: (message: string) => void): FooterConfig {
  try { return readFooterDocument().config; }
  catch {
    warn("Cannot load pi-note.json; using default Pinote footer settings. Check the footer configuration in pi-note's README.");
    return { ...defaultFooterConfig };
  }
}

// Synchronous compare-and-replace: reject edits made while the settings dialog was open,
// preserve unrelated keys, and never leave partial JSON behind.
function replaceConfigDocument(expectedRaw: string | null, change: (root: Record<string, unknown>) => Record<string, unknown>): string {
  const directory = getAgentDir();
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "pi-note.json");
  const lock = join(directory, "pi-note.json.lock");
  let descriptor: number;
  try { descriptor = openSync(lock, "wx", 0o600); }
  catch { throw new Error("Pinote settings are locked. Retry after another save finishes; remove a stale pi-note.json.lock only when no save is running."); }
  const temp = join(directory, `.pi-note-${randomUUID()}.tmp`);
  let raw: string;
  try {
    if (readRaw() !== expectedRaw) throw new Error("Pi-note configuration changed while settings were open. Reopen settings before saving.");
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("pi-note.json is a symlink. Edit its target manually rather than replacing the link.");
    const root = expectedRaw === null ? {} : JSON.parse(expectedRaw);
    if (!object(root)) throw new Error("Invalid pi-note configuration; expected an object.");
    raw = `${JSON.stringify(change(root), null, 2)}\n`;
    writeFileSync(temp, raw, { flag: "wx", mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); closeSync(descriptor); rmSync(lock, { force: true }); }
  return raw;
}
export function saveAgentInterface(value: unknown, expectedRaw: string | null) {
  const agentInterface = parseAgentInterface({ agentInterface: value });
  return replaceConfigDocument(expectedRaw, (root) => ({ ...root, agentInterface }));
}
export function saveFooterConfig(config: FooterConfig, expectedRaw: string | null, handoffPrompt?: string, fieldWatchers?: FieldWatcherConfig[], kittyOneTaskPerTab?: boolean) {
  if (kittyOneTaskPerTab !== undefined) parseKittyOneTaskPerTab({ kittyOneTaskPerTab });
  const checked = parseFooterConfig({ footer: config });
  if (checked.bar == null) delete checked.bar;
  const prompt = handoffPrompt === undefined ? {} : { handoffPrompt: parseHandoffPrompt(handoffPrompt) };
  const raw = replaceConfigDocument(expectedRaw, (root) => {
    if (fieldWatchers !== undefined) {
      root.fieldWatchers = parseFieldWatchers({ fieldWatchers });
      delete root.fieldHandler;
    }
    return { ...root, ...prompt, ...(kittyOneTaskPerTab === undefined ? {} : { kittyOneTaskPerTab }), footer: checked };
  });
  return { config: checked, raw };
}
/** The desktop's Kitty settings shared with Pi: replaces only these keys. */
export function saveKittySettings(settings: Record<string, unknown>, expectedRaw: string | null): string {
  const kittyOneTaskPerTab = parseKittyOneTaskPerTab({ kittyOneTaskPerTab: settings.oneTaskPerTab });
  const onTaskComplete = parseTaskCompletion(settings);
  const { autostartSuffix: suffixes, ...autostart } = parseAutostart(settings);
  const autostartSuffix = suffixes.length === 1 ? suffixes[0] : suffixes;
  // Older desktop versions don't send these keys; preserve any saved preference.
  const contextUpdates = Object.hasOwn(settings, "taskContextUpdates") ? { taskContextUpdates: parseTaskContextUpdates(settings) } : {};
  const priority = Object.hasOwn(settings, "startPriority") ? { startPriority: parseStartPriority(settings) } : {};
  const agentsComplete = Object.hasOwn(settings, "agentsCompleteTasks") ? { agentsCompleteTasks: parseAgentsCompleteTasks(settings) } : {};
  const watcherPrompt = Object.hasOwn(settings, "watcherPrompt") ? parseWatcherPrompt(settings) : undefined;
  const rules = Object.hasOwn(settings, "taskAdditions") ? parseTaskAdditions(settings) : undefined;
  return replaceConfigDocument(expectedRaw, (root) => {
    const next: Record<string, unknown> = { ...root, kittyOneTaskPerTab, onTaskComplete, ...autostart, autostartSuffix, ...contextUpdates, ...priority, ...agentsComplete };
    // One rule stays an object, which pi-note before 0.140.0 needs.
    if (rules && !rules.length) delete next.taskAdditions; else if (rules) next.taskAdditions = rules.length === 1 ? rules[0] : rules;
    if (watcherPrompt === WATCHER_PROMPT) delete next.watcherPrompt; else if (watcherPrompt !== undefined) next.watcherPrompt = watcherPrompt;
    return next;
  });
}
/** The desktop's Fields settings: replaces only the footer definitions and layout. */
export function saveFooterSettings(footer: unknown, expectedRaw: string | null): string {
  if (footer === undefined) throw new Error("footer must be an object");
  const checked = parseFooterConfig({ footer });
  if (checked.bar == null) delete checked.bar;
  return replaceConfigDocument(expectedRaw, (root) => ({ ...root, footer: checked }));
}
/** The desktop's Watchers settings: replaces the watcher list and the shared keys its scripts declare. */
export function saveFieldWatchers(input: unknown, expectedRaw: string | null): string {
  const { entries, shared } = watcherEntries(input);
  return replaceConfigDocument(expectedRaw, (root) => {
    delete root.fieldHandler;
    for (const [key, value] of Object.entries(shared)) if (Array.isArray(value) && !value.length) delete root[key]; else root[key] = value;
    return { ...root, fieldWatchers: entries };
  });
}

export function effectiveFooterFields(config: FooterConfig, notes: Record<string, string> = {}): FooterField[] {
  if (config.fields !== null) return config.fields;
  const seen = new Set(["Bar"]);
  return ["PR", ...(notes.Bar ?? "").split("\n")].flatMap((raw) => {
    const name = raw.normalize("NFC").trim();
    if (!name || seen.has(name)) return [];
    seen.add(name);
    return [defaultFooterField(name)];
  });
}

/** Configured definitions plus unsaved presets. PR is presented as PRs without rewriting settings. */
export function footerCatalog(config: FooterConfig, notes: Record<string, string> = {}): FooterField[] {
  const seen = new Set<string>();
  const configured = config.fields === null
    ? effectiveFooterFields(config, notes).filter((entry) => entry.name !== "PR" || Boolean(notes.PR))
    : config.fields;
  const checked = configured.flatMap((entry) => {
    const field = entry.name === "PR"
      ? { ...entry, name: "PRs", label: entry.label === "PR" ? "PRs" : entry.label } : entry;
    if (seen.has(field.name)) return [];
    try {
      const parsed = parseFooterConfig({ footer: { fields: [field] } }).fields!;
      seen.add(field.name);
      return parsed;
    } catch { return []; }
  }).slice(0, 64);
  return [...checked, ...defaultFieldPresets().filter((preset) => !checked.some((field) => field.name === preset.name))];
}

/** Bottom-bar names in display order. */
export function footerBarNames(config: FooterConfig, catalog: FooterField[]): string[] {
  const known = new Set(catalog.map((field) => field.name));
  const source = config.bar ?? catalog.filter((field) => !field.preset).map((field) => field.name);
  const seen = new Set<string>();
  return source.flatMap((raw) => {
    const name = raw === "PR" ? "PRs" : raw;
    if (!known.has(name) || seen.has(name)) return [];
    seen.add(name);
    return [name];
  });
}

/** Without an explicit bar, every saved field; a preset only when the bar names it. */
export function footerDisplayFields(config: FooterConfig, catalog: FooterField[]): FooterField[] {
  const byName = new Map(catalog.map((field) => [field.name, field]));
  return footerBarNames(config, catalog).flatMap((name) => byName.has(name) ? [byName.get(name)!] : []);
}
