import { getAgentDir } from "./config-path.js";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { parseFieldWatchers, watcherEntries, type FieldWatcherConfig } from "./field-watchers.ts";
import { checkboxValue, fieldTypes, formatPlaceholders, type FieldOption, type FieldType } from "./field-values.ts";

export const defaultHandoffPrompt = "Read the current Pinote task. Summarize your understanding, but don’t start work yet.";
export const defaultNewSessionPrompt = defaultHandoffPrompt;
export function parseNewSessionPrompt(value: unknown): string {
  if (typeof value !== "string" || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(value)) {
    throw new Error("newSessionPrompt in pi-note.json must be a string without control characters (except tabs/newlines).");
  }
  return value;
}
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
export type AgentInterface = "cli" | "tools";
export function parseAgentInterface(root: Record<string, unknown>): AgentInterface {
  const value = Object.hasOwn(root, "agentInterface") ? root.agentInterface : "cli";
  if (value !== "cli" && value !== "tools") throw new Error("agentInterface in pi-note.json must be cli or tools.");
  return value;
}
export const taskOfferPolicies = ["always", "github-remote", "never"] as const;
export type TaskOfferPolicy = typeof taskOfferPolicies[number];
export function parseTaskOfferPolicy(root: Record<string, unknown>): TaskOfferPolicy {
  const value = Object.hasOwn(root, "taskOfferPolicy") ? root.taskOfferPolicy : "always";
  if (!taskOfferPolicies.includes(value as TaskOfferPolicy)) throw new Error("Invalid taskOfferPolicy in pi-note.json");
  return value as TaskOfferPolicy;
}
/** Whether model requests retain all Pinote snapshots still in context, or just the latest. */
export function parseTaskContextUpdates(root: Record<string, unknown>): "append-only" | "latest-only" {
  const value = Object.hasOwn(root, "taskContextUpdates") ? root.taskContextUpdates : "append-only";
  if (value !== "append-only" && value !== "latest-only") throw new Error("taskContextUpdates in pi-note.json must be append-only or latest-only.");
  return value;
}
/** When a launch starts a turn instead of inserting a draft. */
export const autostartModes = ["always", "title-ends-with", "text-ends-with", "title-or-text-ends-with", "any-line-ends-with", "never"] as const;
export type AutostartMode = typeof autostartModes[number];
export function parseAutostart(root: Record<string, unknown>) {
  const autostart = Object.hasOwn(root, "autostart") ? root.autostart : "text-ends-with";
  if (!autostartModes.includes(autostart as AutostartMode)) throw new Error(`autostart in pi-note.json must be one of ${autostartModes.join(", ")}.`);
  const rawSuffix = Object.hasOwn(root, "autostartSuffix") ? root.autostartSuffix : "?";
  const suffixes = Array.isArray(rawSuffix) ? rawSuffix : [rawSuffix];
  if (!suffixes.length || suffixes.length > 100)
    throw new Error("autostartSuffix in pi-note.json must be a string or an array of 1 to 100 strings.");
  const autostartSuffix: string[] = [];
  for (const suffix of suffixes) {
    if (typeof suffix !== "string" || [...suffix].length > 100 || !/^\S(.*\S)?$/.test(suffix))
      throw new Error("Each autostartSuffix in pi-note.json must be one line of 1 to 100 characters, without spaces around it.");
    autostartSuffix.push(suffix);
  }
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
/** What may start Pi on Start in Kitty, highest priority first: the first that applies wins. */
export const startSources = ["start-command", "last-line-command", "autostart"] as const;
export type StartSource = typeof startSources[number];
export function parseStartPriority(root: Record<string, unknown>): StartSource[] {
  const value = Object.hasOwn(root, "startPriority") ? root.startPriority : startSources;
  if (!Array.isArray(value) || value.length !== startSources.length || !startSources.every((source) => value.includes(source)))
    throw new Error(`startPriority in pi-note.json must list ${startSources.join(", ")} once each.`);
  return [...value];
}
export type PinoteSettings = { footer: FooterConfig; handoffPrompt: string; newSessionPrompt?: string };

export type FooterField = { name: string; label: string; link: boolean; format: string; width?: number; enabled?: boolean; instructions?: string; type?: FieldType;
  /** Globally inactive without removing the definition or its saved task values. */
  disabled?: boolean;
  /** Choice options or the checkbox's checked value; either control can appear in the desktop composer. */
  options?: FieldOption[]; checkedValue?: string; composer?: boolean;
  taskList?: boolean; taskListIcon?: boolean; taskListSmall?: boolean;
  /** Kept from agents: no tool, and the value stays out of the context message. */
  internal?: boolean;
  /** The desktop's icon beside the field name: one of its shipped icon names. */
  icon?: string };
/** `fieldIcons` shows a field's icon instead of its label, drawn by the Pinote Icons font. */
export type FooterConfig = { titleWidth: number; fieldWidth: number; maxFields: number; fields: FooterField[] | null; bar?: string[] | null; fieldIcons?: boolean };
export const defaultFooterConfig: FooterConfig = { titleWidth: 60, fieldWidth: 60, maxFields: 4, fields: null, bar: null };
export const defaultFooterField = (name: string): FooterField => ({
  name, label: name, link: true, format: name === "PR" || name === "PRs" ? "#<number>" : "<value>",
});
export const defaultFieldInstructions = (name: string): string => name === "Worktrees"
  ? "Append each worktree root right after choosing or creating it for this task."
  : name === "PRs" || name === "PR"
    ? "Append each PR URL right after creating it."
    : "";
/** Model is what the desktop's Start in Kitty passes to `pi --model`: provider, fuzzy model name and thinking level.
 * The provider is named because a bare name is ambiguous once two providers offer the model. */
const modelPreset = (): FooterField => ({ ...defaultFooterField("Model"), enabled: false, instructions: "", type: "choice", composer: true, internal: true, icon: "sparkles", options: [
  { value: "claude-bridge/fable:medium", label: "Fab mid" }, { value: "claude-bridge/opus:high", label: "Opus high" },
  { value: "openai-codex/astra:medium", label: "Astra mid" }, { value: "openai-codex/sol:high", label: "Sol high" }] });
export const defaultFieldPresets = (): FooterField[] => [...["Worktrees", "PRs"].map((name) => ({
  ...defaultFooterField(name), enabled: false, instructions: defaultFieldInstructions(name),
})), modelPreset()];
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const width = (value: unknown): value is number => Number.isInteger(value) && Number(value) >= 3 && Number(value) <= 1000;
const safeText = (value: unknown): value is string => typeof value === "string" && !/[\x00-\x1f\x7f-\x9f]/u.test(value);

/** A choice field's options: up to 64 distinct single-line values, each with an optional label. A bare string is a value. */
function parseOptions(value: unknown): FieldOption[] {
  if (!Array.isArray(value) || value.length > 64) throw new Error("options must be an array of at most 64 options");
  const seen = new Set<string>();
  return value.map((entry): FieldOption => {
    const option = typeof entry === "string" ? { value: entry } : entry;
    if (!object(option) || !safeText(option.value)) throw new Error("each option needs a value on one line");
    const text = option.value.normalize("NFC").trim();
    // What a task can store: one line of well-formed text.
    if (!text || [...text].length > 256 || /[\u2028\u2029\p{Cs}]/u.test(text)) throw new Error("an option value takes 1 to 256 characters on one line");
    if (seen.has(text)) throw new Error("duplicate option value");
    seen.add(text);
    if (option.label !== undefined && (!safeText(option.label) || [...option.label].length > 64 || /[\u2028\u2029\p{Cs}]/u.test(option.label))) throw new Error("invalid option label");
    const label = (option.label as string | undefined)?.trim();
    return { value: text, ...(label ? { label } : {}) };
  });
}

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
      if (field.enabled !== undefined && typeof field.enabled !== "boolean") throw new Error("enabled must be a boolean");
      if (field.disabled !== undefined && typeof field.disabled !== "boolean") throw new Error("disabled must be a boolean");
      if (field.instructions !== undefined && (typeof field.instructions !== "string" || field.instructions.length > 4096 || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(field.instructions))) throw new Error("instructions must be at most 4096 characters without control characters (except tabs/newlines)");
      if (field.link !== undefined && typeof field.link !== "boolean") throw new Error("link must be a boolean");
      if (field.type !== undefined && !fieldTypes.includes(field.type as FieldType)) throw new Error("type must be text, list, unique-list, choice or checkbox");
      const options = field.options === undefined ? undefined : parseOptions(field.options);
      const checkedValue = field.type === "checkbox" ? checkboxValue(field.checkedValue) : undefined;
      if (field.type === "checkbox" && !checkedValue) throw new Error("checkedValue takes 1 to 256 characters on one line");
      for (const key of ["composer", "taskList", "taskListIcon", "taskListSmall"]) {
        if (field[key] !== undefined && typeof field[key] !== "boolean") throw new Error(`${key} must be a boolean`);
      }
      if (field.internal !== undefined && typeof field.internal !== "boolean") throw new Error("internal must be a boolean");
      if (field.icon !== undefined && (typeof field.icon !== "string" || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(field.icon) || field.icon.length > 64)) throw new Error("icon must be an icon name: lowercase letters, digits and hyphens, at most 64 characters");
      if (field.width !== undefined && !width(field.width)) throw new Error("field width must be an integer from 3 to 1000");
      return { name, label, ...(field.enabled === undefined ? {} : { enabled: field.enabled as boolean }),
        ...(field.disabled === undefined ? {} : { disabled: field.disabled as boolean }),
        ...(field.instructions === undefined ? {} : { instructions: field.instructions as string }), link: field.link as boolean | undefined ?? true, format,
        ...(field.width === undefined ? {} : { width: field.width as number }),
        ...(field.type === undefined ? {} : { type: field.type as FieldType }),
        ...(options === undefined ? {} : { options }), ...(field.composer === undefined ? {} : { composer: field.composer as boolean }),
        ...(checkedValue ? { checkedValue } : {}),
        ...(field.taskList === undefined ? {} : { taskList: field.taskList as boolean }),
        ...(field.taskListIcon === undefined ? {} : { taskListIcon: field.taskListIcon as boolean }),
        ...(field.taskListSmall === undefined ? {} : { taskListSmall: field.taskListSmall as boolean }),
        ...(field.internal === undefined ? {} : { internal: field.internal as boolean }),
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
export function saveFooterConfig(config: FooterConfig, expectedRaw: string | null, handoffPrompt?: string, newSessionPrompt?: string, taskOfferPolicy?: string, fieldWatchers?: FieldWatcherConfig[], kittyOneTaskPerTab?: boolean) {
  if (taskOfferPolicy !== undefined) parseTaskOfferPolicy({ taskOfferPolicy });
  if (kittyOneTaskPerTab !== undefined) parseKittyOneTaskPerTab({ kittyOneTaskPerTab });
  const checked = parseFooterConfig({ footer: config });
  if (checked.bar == null) delete checked.bar;
  const prompts = {
    ...(handoffPrompt === undefined ? {} : { handoffPrompt: parseHandoffPrompt(handoffPrompt) }),
    ...(newSessionPrompt === undefined ? {} : { newSessionPrompt: parseNewSessionPrompt(newSessionPrompt) }),
  };
  const raw = replaceConfigDocument(expectedRaw, (root) => {
    if (fieldWatchers !== undefined) {
      root.fieldWatchers = parseFieldWatchers({ fieldWatchers });
      delete root.fieldHandler;
    }
    return { ...root, ...prompts, ...(taskOfferPolicy === undefined ? {} : { taskOfferPolicy }),
      ...(kittyOneTaskPerTab === undefined ? {} : { kittyOneTaskPerTab }), footer: checked };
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
  return replaceConfigDocument(expectedRaw, (root) => ({ ...root, kittyOneTaskPerTab, onTaskComplete, ...autostart, autostartSuffix, ...contextUpdates, ...priority }));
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
    // A Bar that names Model shows the preset, so saving these fields keeps its options, picker and privacy.
    return [name === "Model" ? { ...modelPreset(), enabled: true } : defaultFooterField(name)];
  });
}

/** Configured definitions plus unsaved presets. PR is presented as PRs without rewriting settings. */
export function footerCatalog(config: FooterConfig, notes: Record<string, string> = {}): FooterField[] {
  const seen = new Set<string>();
  const disabled = disabledFieldNames(config);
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
      return disabled.has(field.name) ? [{ ...parsed[0], disabled: true }] : parsed;
    } catch { return []; }
  }).slice(0, 64);
  return [...checked, ...defaultFieldPresets().filter((preset) => !checked.some((field) => field.name === preset.name))];
}

/** Globally disabled names, including both spellings of the legacy PR field. */
export function disabledFieldNames(config: FooterConfig): Set<string> {
  return new Set((config.fields ?? []).filter((field) => field.disabled)
    .flatMap(({ name }) => name === "PR" || name === "PRs" ? ["PR", "PRs"] : [name]));
}

/** Fields kept from agents: globally disabled or marked internal, saved or preset. PR goes with PRs, which a saved PR is
 * shown as. Unreadable settings throw, so nothing is sent rather than a hidden value. */
export function hiddenFields(config = readFooterDocument().config): Set<string> {
  const names = [...(config.fields ?? []), ...footerCatalog(config)].filter((field) => field.internal).map((field) => field.name);
  return new Set([...disabledFieldNames(config), ...names.flatMap((name) => name === 'PRs' || name === 'PR' ? ['PRs', 'PR'] : [name])]);
}

/** Bottom-bar names in display order. Layout edits retain globally disabled slots. */
export function footerBarNames(config: FooterConfig, catalog: FooterField[], includeDisabled = false): string[] {
  const disabled = disabledFieldNames(config);
  const known = new Set(catalog.filter((field) => includeDisabled || !field.disabled && !disabled.has(field.name)).map((field) => field.name));
  const source = config.bar ?? catalog.filter((field) => field.enabled !== false).map((field) => field.name);
  const seen = new Set<string>();
  return source.flatMap((raw) => {
    const name = raw === "PR" ? "PRs" : raw;
    if (!known.has(name) || seen.has(name)) return [];
    seen.add(name);
    return [name];
  });
}

/** An explicit bar overrides `enabled`, but never the global `disabled` flag. */
export function footerDisplayFields(config: FooterConfig, catalog: FooterField[]): FooterField[] {
  const byName = new Map(catalog.map((field) => [field.name, field]));
  return footerBarNames(config, catalog).flatMap((name) => byName.has(name) ? [byName.get(name)!] : []);
}
