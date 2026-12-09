import {
  extractedEnumMembers,
  vanillaIdsByType,
  vanillaModifierNames,
  vanillaPlacement,
  vanillaScriptedParameters,
} from "../generated/vanilla/index.js";
import type { DiagnosticCode } from "../diagnostics.js";
import { vanillaFiles } from "../generated/vanilla/files.js";
import { vanillaLocalisationKeys } from "../generated/vanilla/localisation-keys.js";
import { vanillaMeshAnimations } from "../generated/vanilla/mesh-animations.js";
import {
  vanillaAiBudgetCategories,
  vanillaAiParentExpenditure,
  vanillaAiParentUpkeep,
  vanillaEconomicPlanSubplans,
  vanillaGuiElements,
  vanillaHorizontalScrollbars,
  vanillaPolicyOptions,
  vanillaScriptIds,
  vanillaScriptedVariables,
} from "../generated/vanilla/script-facts.js";
import { definitionFilePath } from "../runtime/emit.js";
import { LOCALISATION_LANGUAGES } from "../runtime/localisation.js";
import type { DefinitionRecord, Mod, RawFileRecord } from "../runtime/mod.js";
import { isBare, isCompared, isEntries, isRaw, isRepeated } from "../runtime/values.js";
import { definitionIds } from "../schema/definition-ids.js";
import {
  firstDefinitionWins,
  LAST_DEFINITION_LOG,
  precedenceOf,
  readOrder,
  type DefinitionPrecedence,
} from "../schema/definition-precedence.js";
import { captureFromDocument } from "../schema/extraction.js";
import { foldedPath, namedFiles } from "../schema/file-references.js";
import { localisationKey } from "../schema/ir.js";
import {
  localisationKeyIn,
  namedStrings,
  requirementApplies,
  variantHolds,
  type FieldOccurrence,
  type VariantSubject,
} from "../schema/localisation-references.js";
import {
  engineCommandNames,
  loadBlockOfEntries,
  loadChecks,
  type LoadBlock,
  type LoadCheckContext,
  type LoadEntry,
  type LoadValue,
} from "../schema/load-checks.js";
import {
  categoryBudgetUse,
  guiElementsOf,
  policyOptionsOf,
  subplansOf,
  type CategoryBudgetUse,
  type GuiElement,
  type Subplan,
} from "../schema/load-facts.js";
import { engineFixedEnums } from "../schema/merged-types.js";
import { meshAnimationsOf } from "../schema/mesh-animations.js";
import { NodeKind, parse, type Document, type EntryNode } from "../syntax/index.js";
import { movedFields } from "../schema/reader-fields.js";
import { namesNoDefinition, referenceLabel, referenceTargets, type ReferenceTargets } from "../schema/references.js";
import {
  NO_SCOPE,
  namesScope,
  scopelessEvents,
  scopelessOnActions,
  scopelessTypedEvent,
} from "../schema/scopeless-on-actions.js";
import { schema } from "../schema/index.js";
import { branchChain, isBranchBody, type BranchChain } from "../schema/script-order.js";
import { expandModifierNames, mergeIdsByType } from "../schema/modifier-namespace.js";
import {
  applyScope,
  comparesIn,
  frameOf,
  scopesTaken,
  requiredKeys,
  SchemaResolver,
  valuesFor,
  type BlockRules,
  type KeyResolution,
  type ResolvedValue,
  type ScopeState,
} from "../schema/resolve.js";
import { rawDefinitions } from "./raw-definitions.js";
import { scriptIdFindings, type ScriptedCall, type ScriptedDefinition } from "./script-ids.js";
import type {
  DefinitionType,
  EnumDefinition,
  ExtractionStep,
  SchemaModel,
  ScriptCommandDefinition,
  ValueRule,
} from "../schema/ir.js";

/**
 * Checks a mod against the schema before it reaches the game.
 *
 * The game reports almost nothing when a mod is wrong: an unknown key is
 * ignored, a missing string shows as the key itself, and a reference to
 * something that does not exist fails at the moment it is used, possibly hours
 * into a session. These are the mistakes that can be caught without launching.
 *
 * Every key is checked, at every depth. A definition body is a handful of keys
 * and the script inside it is hundreds — `allow = { has_country_flagg = yes }`
 * is the mistake that actually gets made, and checking only the outer level
 * would pass it without a word, exactly as the game does.
 */

export interface ValidationDiagnostic {
  readonly severity: "error" | "warning";
  readonly code: DiagnosticCode;
  readonly message: string;
  readonly definition: string;
  /** Where inside the definition, dotted. Empty for the definition itself. */
  readonly path: string;
}

export interface ValidationOptions {
  /**
   * Languages a definition's required strings must exist in. Defaults to
   * English. Named as the game names them, `l_japanese`, or as their folder
   * is, `japanese`: the command line takes either, and a caller that passes
   * on what it gave the command line should not be told every string is
   * missing. A name the game reads no language under is reported, since
   * checking it would check nothing.
   */
  readonly languages?: readonly string[];
  readonly model?: SchemaModel;
  /**
   * The mods this one builds on: the ones its `dependencies` name, which the
   * game loads before it.
   *
   * What they define counts as defined here — their ids, the scripted effects
   * and triggers a call may name, the strings and the files they ship, the
   * modifiers and the enum members their definitions bring into existence —
   * and nothing of theirs is checked or reported: each is checked as a mod of
   * its own. Without them a button that calls a scripted effect of the mod it
   * extends is told the effect is no key, which is right for what could be
   * seen and wrong for what the game loads.
   *
   * One that this mod's `dependencies` do not name is reported: the game
   * loads mods in the order of their names unless told otherwise, and what
   * a mod builds on has to be loaded first.
   */
  readonly dependencies?: readonly Mod[];
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** The enums a key's value must be a member of, when every rule says so. */
function enumsOf(values: readonly ResolvedValue[]): readonly string[] {
  const ids: string[] = [];

  for (const value of values) {
    if (value.kind === "enum") {
      ids.push(value.enum);
      continue;
    }
    // One rule that is not an enum is enough to make the value unconstrained:
    // a field is often `enum | scalar`, and reporting the scalar would be wrong.
    return [];
  }

  return ids;
}

/**
 * Whether a string could be something other than the literal it looks like.
 *
 * `@cost`, `value:my_script_value`, `$PARAM$` and inline maths all stand in for
 * a value that is only known when the game reads the file, so nothing here can
 * check what they resolve to.
 */
function isIndirect(value: string): boolean {
  return value.startsWith("@") || value.includes("$") || value.includes(":") || value.includes("[");
}

interface Walker {
  readonly resolver: SchemaResolver;
  readonly model: SchemaModel;
  readonly modifiers: ReadonlySet<string>;
  readonly idsByType: Readonly<Record<string, readonly string[]>>;
  /** Every id of a type, the base game's and the mod's; `undefined` for a type nothing is indexed of. */
  readonly known: (type: string) => ReadonlySet<string> | undefined;
  /** Extracted enum members, vanilla’s joined with the ones this mod defines. */
  readonly enumMembers: Readonly<Record<string, readonly string[]>>;
  /** Keys the game injects script through, lower-cased. Just `inline_script`. */
  readonly macroKeys: ReadonlySet<string>;
  /** Whether the game would find a file at a path: one it ships, or one the mod writes. */
  readonly fileExists: (path: string) => boolean;
  /** Whether a trigger of this name exists: one of the executable's, or a scripted one. */
  readonly isTrigger: (name: string) => boolean;
  /** Whether a string exists in a language: the mod's own, or the base game's. */
  readonly localised: (language: string, key: string) => boolean;
  readonly languages: readonly string[];
  /** The type of the definition being walked. */
  type: string;
  /** Whether the definition being walked is in a variant of its type. */
  inVariant: (variant: string) => boolean;
  /** Why the definition being walked has no scope, when it is known to have none. */
  noScope: string | undefined;
  /** The mod's own scripted effects and triggers, by `family:id`, for reading a call in its caller's scope. */
  readonly scripted: ReadonlyMap<string, DefinitionRecord>;
  /**
   * What each one read in the wrong scope, by the scope it was called in, for
   * the definition being walked: a body called from ten places in one scope
   * is read once.
   */
  readonly followed: Map<string, readonly ValidationDiagnostic[]>;
  /**
   * The calls of the mod's own scripted effects and triggers found so far;
   * none while a call is being followed, whose body is read again and is
   * counted where it is defined.
   */
  readonly calls: ScriptedCall[] | undefined;
  /** The scripted effect or trigger being walked, as `effect:id`; none for any other definition. */
  caller: string | undefined;
  /** The strings already reported missing, by definition, language and key. */
  readonly unlocalised: Set<string>;
  readonly diagnostics: ValidationDiagnostic[];
}

/**
 * Whether this is the first time a definition is found to lack a string.
 *
 * One string is often named twice: a special project's `key` is its id, and
 * two options may share a tooltip. Writing the string once mends every one of
 * them, so it is reported once per definition.
 */
function firstMention(seen: Set<string>, definition: string, language: string, key: string): boolean {
  const mention: string = `${definition}\t${language}\t${key}`;

  if (seen.has(mention)) {
    return false;
  }

  seen.add(mention);
  return true;
}

/** The base game's localisation keys, built once: there are 162,858 of them. */
let vanillaKeys: ReadonlySet<string> | undefined;

function vanillaLocalisation(): ReadonlySet<string> {
  vanillaKeys ??= new Set(vanillaLocalisationKeys);
  return vanillaKeys;
}

/**
 * The base game's files in one directory. Its own entries only: the listing
 * is a plain object, and a mod may well write a directory called
 * `constructor`.
 */
function vanillaFilesIn(directory: string): readonly string[] {
  return Object.hasOwn(vanillaFiles, directory) ? (vanillaFiles[directory] ?? []) : [];
}

/** Every file the base game ships, as a path from its root, lower-cased; built once. */
let vanillaPaths: ReadonlySet<string> | undefined;

function vanillaFilePaths(): ReadonlySet<string> {
  if (vanillaPaths === undefined) {
    const paths = new Set<string>();
    for (const [directory, names] of Object.entries(vanillaFiles)) {
      for (const name of names) {
        paths.add(`${directory}/${name}`.toLowerCase());
      }
    }
    vanillaPaths = paths;
  }
  return vanillaPaths;
}

/**
 * The files the game would find with these mods installed, the mod checked
 * and the ones it builds on: the base game's, and every file a mod writes —
 * its assets, its raw files and the files its definitions land in.
 *
 * Not the base game's files in a directory one of the mods names in
 * `replace_path`: the game reads none of them, whichever mod said so, and one
 * no mod ships itself is not there. As the definitions of such a directory
 * are treated, the directory is the one named and not the ones inside it.
 *
 * Folded, as the file system the game is mostly run on folds: a texture
 * shipped as `Body.dds` is found under `body.dds` there.
 */
function fileLookup(mods: readonly Mod[]): (path: string) => boolean {
  const written = new Set<string>();
  const hidden = new Set<string>();

  for (const mod of mods) {
    for (const path of mod.options.replacePaths ?? []) {
      hidden.add(foldedPath(path));
    }
    for (const asset of mod.assets) {
      written.add(foldedPath(asset.path));
    }
    for (const file of mod.files) {
      written.add(foldedPath(file.path));
    }
    for (const definition of mod.definitions) {
      const path: string | undefined = definitionFilePath(mod.options, definition);
      if (path !== undefined) {
        written.add(foldedPath(path));
      }
    }
  }

  return (path: string): boolean => {
    const wanted: string = foldedPath(path);
    if (written.has(wanted)) {
      return true;
    }
    const slash: number = wanted.lastIndexOf("/");
    return !hidden.has(slash < 0 ? "" : wanted.slice(0, slash)) && vanillaFilePaths().has(wanted);
  };
}

/**
 * The animation ids each mesh this mod defines gives its animations, by mesh:
 * the ones written with `define`, and the ones in a `.gfx` the mod ships as a
 * raw file.
 *
 * `null` for a mesh whose animations cannot all be read — one written with
 * `raw()` that does not parse, an `inline_script` in the mesh, an id only the
 * game can work out. Such a mesh declares something this cannot see, which is
 * not the same as declaring nothing: read as none, every state of its entity
 * was told its mesh is not animated.
 */
function ownMeshAnimations(
  definitions: readonly DefinitionRecord[],
  parsed: ReadonlyMap<string, Document>,
): ReadonlyMap<string, ReadonlySet<string> | null> {
  const fromFiles = new Map<string, Set<string>>();
  const unreadable = new Set<string>();

  for (const document of parsed.values()) {
    meshAnimationsOf(document, fromFiles, unreadable);
  }

  const meshes = new Map<string, ReadonlySet<string> | null>(fromFiles);
  for (const name of unreadable) {
    meshes.set(name, null);
  }

  for (const definition of definitions) {
    if (definition.type !== "model_mesh") {
      continue;
    }

    // As the load checks read a body: `repeated()` is the key once per value
    // and `raw()` the script it holds, parsed.
    const body: LoadBlock = loadBlockOf(definition.body);
    const ids = new Set<string>(fromFiles.get(definition.id));
    let readable: boolean = !body.open && !unreadable.has(definition.id);

    for (const entry of body.entries) {
      if (entry.key?.toLowerCase() !== "animation") {
        continue;
      }
      if (entry.value.kind !== "block" || entry.value.open) {
        readable = false;
        continue;
      }
      for (const field of entry.value.entries) {
        if (field.key?.toLowerCase() !== "id") {
          continue;
        }
        if (field.value.kind === "scalar" && !isIndirect(field.value.text)) {
          ids.add(field.value.text);
        } else {
          readable = false;
        }
      }
    }

    meshes.set(definition.id, readable ? ids : null);
  }

  return meshes;
}

/**
 * A string a definition names, checked in every language asked for.
 *
 * The game shows a key nothing defines as the key itself, wherever it shows
 * the string: an event titled `sts_demo.1.name` that the mod never wrote reads
 * "sts_demo.1.name". A key the base game defines is as good as one the mod does.
 */
function checkNamedString(walker: Walker, definition: string, path: string, name: string, where: string): void {
  for (const language of walker.languages) {
    if (walker.localised(language, name) || !firstMention(walker.unlocalised, definition, language, name)) {
      continue;
    }

    walker.diagnostics.push({
      severity: "warning",
      code: "missing-localisation",
      message: `No ${language} string for ${name}, which ${where}; the game will show the key itself.`,
      definition,
      path,
    });
  }
}

/**
 * Every string a value names, by its rules' patterns: `$` is the value itself,
 * so a policy option written `name = sts_open` names `sts_open` and
 * `sts_open_desc`, and a policy flag `sts_open_name` alone.
 */
function checkNamedStrings(
  walker: Walker,
  definition: string,
  path: string,
  value: string,
  patterns: readonly string[],
  key: string,
  item: boolean,
): void {
  const named: string | undefined = patterns.length === 0 ? undefined : localisationKeyIn(value);

  if (named === undefined) {
    return;
  }

  const written: string = item ? `${key} = { ${named} }` : `${key} = ${named}`;

  for (const pattern of patterns) {
    checkNamedString(
      walker,
      definition,
      path,
      localisationKey(pattern, named),
      pattern === "$" ? `${written} names` : `${written} asks for`,
    );
  }
}

function enumMembers(walker: Walker, id: string): readonly string[] {
  const definition: EnumDefinition | undefined = walker.model.enums.find((candidate) => candidate.id === id);

  if (definition === undefined) {
    return [];
  }

  return definition.kind === "static-enum" ? definition.values : (walker.enumMembers[id] ?? []);
}

/** One entry of a body, as a route sees it. A value with no key has none. */
type ExtractionEntry = readonly [key: string | undefined, value: unknown];

/**
 * A body's entries, keyed ones and the ones with no key alike.
 *
 * `building_sets = { sts_set }` is a block of values with no keys, and reading
 * only the keyed entries drops every member such a list holds — which is most
 * of what these enums are made of.
 */
function extractionEntries(value: unknown): readonly ExtractionEntry[] {
  if (isEntries(value)) {
    return value.entries.map((entry): ExtractionEntry =>
      isBare(entry) ? [undefined, entry.bare] : [entry[0], entry[1]],
    );
  }

  if (Array.isArray(value)) {
    return (value as readonly unknown[]).map((item): ExtractionEntry => [undefined, item]);
  }

  if (typeof value !== "object" || value === null || isRaw(value) || isRepeated(value) || isCompared(value)) {
    return [];
  }

  return Object.entries(value);
}

/**
 * The occurrences one field stands for.
 *
 * Only `repeated()` writes a key more than once, so only it stands for several
 * occurrences. An array is one value list, and extraction has to read it the
 * same way the emitter writes it or the two disagree about what a mod said.
 */
function occurrencesOf(value: unknown): readonly unknown[] {
  return isRepeated(value) ? value.values : [value];
}

/**
 * Where an extracted enum's members come from in a body this mod wrote.
 *
 * The same route the indexer follows over the game's files, followed over a
 * definition body instead. Without it a mod that defines an event chain and
 * then counts it is told its own counter is not one — the members were read off
 * vanilla once and never joined with what the mod brings into existence, which
 * is exactly what the modifier namespace already does.
 */
function captureFromBody(
  entries: readonly ExtractionEntry[],
  route: readonly ExtractionStep[],
  into: Set<string>,
): void {
  const step: ExtractionStep | undefined = route[0];

  if (step === undefined) {
    return;
  }

  const rest: readonly ExtractionStep[] = route.slice(1);

  if (step.kind === "capture") {
    for (const [key, value] of entries) {
      if (step.source === "key") {
        if (key !== undefined) {
          into.add(key);
        }
        continue;
      }
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        into.add(String(value));
      }
    }
    return;
  }

  for (const [key, value] of entries) {
    if (step.kind === "field" && key !== step.key) {
      continue;
    }

    for (const occurrence of occurrencesOf(value)) {
      if (isBlockLike(occurrence)) {
        captureFromBody(extractionEntries(occurrence), rest, into);
        continue;
      }

      // `counter = my_counter` with a capture next: the value is the member, and
      // there is no block to descend into.
      if (rest[0]?.kind === "capture") {
        captureFromBody([[key, occurrence]], rest, into);
      }
    }
  }
}

/**
 * Extracted enum members, joined with the ones the mod's own definitions add.
 *
 * A route names the directory it reads, so a definition contributes only where
 * the game would have read it from.
 */
function withOwnEnumMembers(
  model: SchemaModel,
  definitions: readonly DefinitionRecord[],
  parsed: ReadonlyMap<string, Document>,
): Readonly<Record<string, readonly string[]>> {
  const merged: Record<string, readonly string[]> = { ...extractedEnumMembers };

  for (const definition of model.enums) {
    if (definition.kind !== "extracted-enum" || engineFixedEnums[definition.id] !== undefined) {
      continue;
    }

    const found = new Set<string>();

    for (const source of definition.sources) {
      const covers = (directory: string): boolean =>
        source.includeSubdirectories
          ? directory === source.directory || directory.startsWith(`${source.directory}/`)
          : directory === source.directory;

      for (const record of definitions) {
        if (!covers(record.directory)) {
          continue;
        }

        // A route that starts at the file root sees the definition's own key;
        // one that does not starts inside the body, which is where the indexer
        // descends to before following it.
        captureFromBody(
          source.startFromRoot ? [[record.id, record.body]] : extractionEntries(record.body),
          source.route,
          found,
        );
      }

      for (const [path, document] of parsed) {
        // The emitter takes either separator and writes one; reading only `/`
        // here put a file written `common\component_tags\x.txt` in no
        // directory at all, so what it declared was never seen.
        const normalised: string = normalisedPath(path);
        const separator: number = normalised.lastIndexOf("/");
        if (covers(separator < 0 ? "" : normalised.slice(0, separator))) {
          captureFromDocument(document.entries, source.route, source.startFromRoot, found);
        }
      }
    }

    if (found.size > 0) {
      merged[definition.id] = [...new Set([...(merged[definition.id] ?? []), ...found])];
    }
  }

  return merged;
}

/**
 * A raw file's path as the emitter writes it: one separator, no `.` segment.
 *
 * The emitter takes either separator and reads `./common/x.txt` as the
 * `common/x.txt` it writes, so everything that asks which directory a raw
 * file is in has to read the path the same way.
 */
function normalisedPath(written: string): string {
  return written
    .replaceAll("\\", "/")
    .split("/")
    .filter((part) => part !== "" && part !== ".")
    .join("/");
}

/**
 * A mod's raw files, parsed once: the ones that parse.
 *
 * A raw file is script the mod wrote for a type this library has no shape
 * for, and `common/component_tags` is exactly that: a list of words with no
 * definition type behind it. Parsed once, because a route per file per enum
 * would parse the same file twenty-seven times.
 */
function parseRawFiles(files: readonly RawFileRecord[]): ReadonlyMap<string, Document> {
  const parsed = new Map<string, Document>();

  for (const record of files) {
    const result = parse(record.contents);
    if (result.errors.length === 0) {
      parsed.set(record.path, result.document);
    }
  }

  return parsed;
}

/**
 * The definitions a mod's raw files declare, by type.
 *
 * `mod.file()` ships what `define()` has no shape for, and a mod's own `.gfx`
 * of sprites, its `.asset` of entities and a `common/scripted_triggers` file
 * written by hand are definitions the game loads like any other. Knowing only
 * `define()`'s, the check reported every call to such a trigger as an unknown
 * key. A file counts for a type when it sits where the type is read from and
 * has the extension the game reads there.
 */
function rawFileIds(model: SchemaModel, parsed: ReadonlyMap<string, Document>): Record<string, string[]> {
  const ids: Record<string, string[]> = {};

  for (const [written, document] of parsed) {
    const path: string = normalisedPath(written);
    const slash: number = path.lastIndexOf("/");
    const directory: string = slash < 0 ? "" : path.slice(0, slash);
    const name: string = path.slice(slash + 1);
    const dot: number = name.lastIndexOf(".");
    const extension: string = dot < 0 ? "" : name.slice(dot).toLowerCase();

    for (const type of model.definitionTypes) {
      const source = type.source;
      const covers: boolean = source.includeSubdirectories
        ? directory === source.directory || directory.startsWith(`${source.directory}/`)
        : directory === source.directory;

      if (
        !covers ||
        (source.files !== undefined && !source.files.includes(name)) ||
        extension !== (vanillaPlacement[type.id]?.extension ?? ".txt")
      ) {
        continue;
      }

      for (const claim of definitionIds(type, document, name)) {
        (ids[type.id] ??= []).push(claim.id);
      }
    }
  }

  return ids;
}

/**
 * A body value as the game's own load checks read it.
 *
 * `repeated()` is the key once per value, `gt(1)` its value, and `raw()` the
 * script it holds, parsed. An `inline_script`, or raw text that does not
 * parse, leaves the block open: something is in it that nothing here can see.
 */
function loadValueOf(value: unknown): LoadValue | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === "boolean") {
    return { kind: "scalar", text: value ? "yes" : "no" };
  }
  if (typeof value === "string" || typeof value === "number") {
    return { kind: "scalar", text: String(value) };
  }
  if (isCompared(value)) {
    return loadValueOf(value.value);
  }
  if (isRaw(value)) {
    const result = parse(value.text);
    const written: readonly EntryNode[] = result.document.entries.filter((entry) => entry.kind !== NodeKind.Trivia);
    const only: EntryNode | undefined = written[0];
    if (result.errors.length > 0 || written.length !== 1 || only === undefined) {
      return { kind: "unreadable" };
    }
    if (only.kind === NodeKind.Block) {
      return loadBlockOfEntries(only.entries);
    }
    return only.kind === NodeKind.Scalar
      ? (loadBlockOfEntries([only]).entries[0]?.value ?? { kind: "unreadable" })
      : { kind: "unreadable" };
  }
  return isBlockLike(value) ? loadBlockOf(value) : { kind: "unreadable" };
}

function loadBlockOf(body: unknown): LoadBlock {
  if (isRaw(body)) {
    const read: LoadValue | undefined = loadValueOf(body);
    return read?.kind === "block" ? read : { kind: "block", entries: [], open: true };
  }

  const entries: LoadEntry[] = [];
  let open = false;

  const add = (key: string | undefined, value: unknown): void => {
    for (const occurrence of key === undefined ? [value] : occurrencesOf(value)) {
      const read: LoadValue | undefined = loadValueOf(occurrence);
      if (read === undefined) {
        continue;
      }
      if (key?.toLowerCase() === "inline_script") {
        open = true;
      }
      entries.push({ key, value: read });
    }
  };

  if (isEntries(body)) {
    // An ordered list keeps keyed and bare entries in the order written.
    for (const entry of body.entries) {
      if (isBare(entry)) {
        add(undefined, entry.bare);
      } else {
        add(entry[0], entry[1]);
      }
    }
  } else {
    const { keyed, bare } = entriesOf(body);
    for (const item of bare) {
      add(undefined, item);
    }
    for (const [key, value] of keyed) {
      add(key, value);
    }
  }

  return { kind: "block", entries, open };
}

/**
 * The entries a body value holds: its key/value pairs, and the values with no
 * key — every element of an array, and each `bare()` of an ordered list.
 */
function entriesOf(value: unknown): {
  readonly keyed: readonly (readonly [string, unknown])[];
  readonly bare: readonly unknown[];
} {
  if (isEntries(value)) {
    const keyed: (readonly [string, unknown])[] = [];
    const bare: unknown[] = [];

    for (const entry of value.entries) {
      if (isBare(entry)) {
        bare.push(entry.bare);
      } else {
        keyed.push(entry);
      }
    }

    return { keyed, bare };
  }

  if (Array.isArray(value)) {
    return { keyed: [], bare: value };
  }

  if (typeof value !== "object" || value === null || isRaw(value) || isRepeated(value)) {
    return { keyed: [], bare: [] };
  }

  return { keyed: Object.entries(value), bare: [] };
}

/** Whether a value is a block rather than a scalar, for deciding to recurse. */
function isBlockLike(value: unknown): boolean {
  if (isEntries(value)) {
    return true;
  }
  if (Array.isArray(value)) {
    return true;
  }
  return typeof value === "object" && value !== null && !isRaw(value) && !isRepeated(value) && !isCompared(value);
}

function checkValue(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: unknown,
  resolution: KeyResolution,
  read: readonly ResolvedValue[],
): void {
  const values: readonly ResolvedValue[] = resolution.values;

  // A reference to something neither vanilla nor this mod defines fails when the
  // game reaches it, which can be a long way into a session. The types a key
  // may point at are alternatives: a name is unresolved when it is none of them.
  const pointsAt: ReferenceTargets = referenceTargets(read);

  if (pointsAt.types.length > 0) {
    const candidates: readonly unknown[] = Array.isArray(value) ? value : [value];

    for (const candidate of candidates) {
      // A number is a reference too where the identifiers are numbers: a
      // technology tier is `0` … `5` and every technology writes `tier = 3`.
      // Reading only strings meant `tier = 99` pointed at nothing and was told
      // nothing, which is the whole thing this check exists to say.
      const named: string | undefined =
        typeof candidate === "string" ? candidate : typeof candidate === "number" ? String(candidate) : undefined;

      if (named === undefined || isIndirect(named)) {
        continue;
      }

      if (namesNoDefinition(pointsAt, named, walker.known)) {
        walker.diagnostics.push({
          severity: "warning",
          code: "unresolved-reference",
          message: `${key} points at ${referenceLabel(pointsAt)} ${named}, which is neither in vanilla nor defined by this mod.`,
          definition,
          path,
        });
      }
    }
  }

  // A value outside what the rules accept is dropped as silently as an unknown
  // key. Only reported when every rule for the key agrees — a key is often
  // `integer | scalar`, and reporting one of the alternatives would be wrong.
  const enumIds: readonly string[] = enumsOf(values);

  if (enumIds.length > 0 && typeof value === "string" && !isIndirect(value)) {
    const allowed: readonly string[] = enumIds.flatMap((id) => enumMembers(walker, id));

    if (allowed.length > 0 && !allowed.some((member) => member.toLowerCase() === value.toLowerCase())) {
      walker.diagnostics.push({
        severity: "warning",
        code: "unknown-value",
        message: `${key} = ${value} is not one of ${enumIds.join(", ")}.`,
        definition,
        path,
      });
    }
  }

  const numeric: "integer" | "number" | undefined = numericOf(values);

  if (numeric !== undefined && typeof value === "string" && !isIndirect(value)) {
    const looksNumeric: boolean = numeric === "integer" ? /^-?\d+$/u.test(value) : /^-?\d*\.?\d+$/u.test(value);

    if (!looksNumeric) {
      walker.diagnostics.push({
        severity: "warning",
        code: "unknown-value",
        message: `${key} takes a${numeric === "integer" ? "n integer" : " number"}, and ${JSON.stringify(value)} is not one.`,
        definition,
        path,
      });
    }
  }
}

/**
 * A file a value names that nothing ships.
 *
 * Where every rule reads the value as a file — a sprite's `textureFile`, a
 * mesh's `file`, each texture of a portrait — the game looks for it among its
 * own files and the mod's, and one that is not there is logged and drawn as
 * nothing: `Could not find mesh file … switching to gfx/models/test_object.mesh`
 * (`0x1a6c9c0`, `pdxmeshtype.cpp:139`), `Cannot find character texture file`
 * (`0xef4cd0`, `portraits.cpp:586`), `Texture Handler encountered missing
 * texture file` (`0x1cd9f10`). Of the 32,678 files the base game's own
 * definitions name this way, it ships all but the handful listed beside the
 * gate that counts them.
 */
function checkNamedFile(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: string,
  values: readonly ResolvedValue[],
): void {
  if (value.length === 0 || isIndirect(value)) {
    return;
  }

  const wanted: readonly string[] = namedFiles(values, value);
  const first: string | undefined = wanted[0];

  if (first === undefined || wanted.some((candidate) => walker.fileExists(candidate))) {
    return;
  }

  walker.diagnostics.push({
    severity: "warning",
    code: "missing-file",
    message:
      first === value.trim()
        ? `${key} names the file ${first}, which neither the base game nor this mod ships. The game logs the file as missing and draws nothing in its place, or its test object for a mesh. Ship it with mod.asset(), at that path.`
        : `${key} = ${value} is the file ${first}, which neither the base game nor this mod ships. The game logs it as missing and falls back to a default. Ship it with mod.asset(), at that path.`,
    definition,
    path,
  });
}

/** The numeric type a key takes, when every rule for it says the same one. */
function numericOf(values: readonly ResolvedValue[]): "integer" | "number" | undefined {
  if (values.length === 0) {
    return undefined;
  }

  let seen: "integer" | "number" | undefined;

  for (const value of values) {
    if (value.kind !== "primitive" || (value.type !== "integer" && value.type !== "number")) {
      return undefined;
    }

    if (seen !== undefined && seen !== value.type) {
      return "number";
    }

    seen = value.type;
  }

  return seen;
}

/**
 * One bare value in a list.
 *
 * `prerequisites = { tech_a tech_b }` is a block of bare items, not a key
 * holding an array, so the item rules are what say what they point at.
 */
function checkItem(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: unknown,
  items: readonly ValueRule[],
): void {
  if (typeof value !== "string" || isIndirect(value)) {
    return;
  }

  const pointsAt: ReferenceTargets = referenceTargets(items);

  if (namesNoDefinition(pointsAt, value, walker.known)) {
    walker.diagnostics.push({
      severity: "warning",
      code: "unresolved-reference",
      message: `${key} points at ${referenceLabel(pointsAt)} ${value}, which is neither in vanilla nor defined by this mod.`,
      definition,
      path,
    });
  }
}

/**
 * Whether a command may be written where it was.
 *
 * A trigger reads one kind of object and answers `false` everywhere else, for
 * ever, without a word. The scope is only checked when it is known: a chain, a
 * run-time lookup or an undocumented link leaves it unknown, and an unknown
 * scope reports nothing.
 */
function checkScope(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  resolution: KeyResolution,
  scope: ScopeState,
): void {
  const current: string | undefined = scope.current;

  if (current === undefined) {
    return;
  }

  // The corpus declares a command once per value shape, so one name can resolve
  // to several rules. They are alternatives: the scope is wrong only when none
  // of them accepts it, and it is one mistake however many rules said so.
  const constrained: readonly ScriptCommandDefinition[] = resolution.commands.filter(
    (command) => command.input.kind === "listed-scopes" && command.input.scopes.length > 0,
  );

  if (constrained.length === 0) {
    return;
  }

  const accepted: boolean = constrained.some(
    (command) => command.input.kind === "listed-scopes" && command.input.scopes.some((allowed) => allowed === current),
  );

  if (accepted) {
    return;
  }

  const allowed: readonly string[] = [
    ...new Set(constrained.flatMap((command) => (command.input.kind === "listed-scopes" ? command.input.scopes : []))),
  ];

  walker.diagnostics.push({
    severity: "error",
    code: "wrong-scope",
    message:
      current === NO_SCOPE
        ? `${key} reads a ${allowed.join(" or a ")}, and here there is no scope at all: ${walker.noScope ?? "nothing hands this block one"}. There is nothing for it to read.`
        : constrained.every((command) => command.family === "effect")
          ? `${key} acts on a ${allowed.join(" or a ")}, and here the scope is ${current}. An effect given another kind of object does nothing.`
          : `${key} reads a ${allowed.join(" or a ")}, and here the scope is ${current}. The game answers it false for ever rather than reporting anything.`,
    definition,
    path,
  });
}

/**
 * A value that names one kind of object where the rules take another.
 *
 * `set_home_base = capital_scope` hands a fleet a planet for its home base,
 * and `auto_follow_fleet = { target = root }` in a country's event a country
 * to follow. Only where one step says what the value names — `this`, `root`,
 * or a link that lands on one kind of object — and every rule for the key
 * says which kinds it takes. Read the same way over the base game, every
 * target it names so is of a kind its rule takes.
 */
function checkTargetScope(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: string,
  read: readonly ResolvedValue[],
  scope: ScopeState,
): void {
  const wanted: readonly string[] = scopesTaken(read);

  if (wanted.length === 0) {
    return;
  }

  const named: string | undefined = walker.resolver.scopeNamed(value, scope);

  if (named === undefined || named === NO_SCOPE || wanted.includes(named)) {
    return;
  }

  walker.diagnostics.push({
    severity: "error",
    code: "wrong-scope",
    message: `${key} = ${value} names a ${named}, and ${key} takes a ${wanted.join(" or a ")}. Given another kind of object, the game has nothing to act on.`,
    definition,
    path,
  });
}

/** Whether some rule for a key reads a number, or what stands for one: a variable, a script value. */
function readsNumber(values: readonly ResolvedValue[]): boolean {
  return values.some(
    (rule) =>
      rule.kind === "script-value" ||
      (rule.kind === "primitive" &&
        (rule.type === "integer" ||
          rule.type === "number" ||
          rule.type === "percentage" ||
          rule.type === "script-value")) ||
      (rule.kind === "named-value" && rule.value === "variable") ||
      (rule.kind === "value-set" && rule.set === "variable") ||
      (rule.kind === "enum" && rule.enum === "exe_set_variable"),
  );
}

/**
 * A trigger named as a value, where there is no trigger of that name.
 *
 * `order_by = trigger:fleet_power` and `value = trigger:num_pops` read a
 * number off a trigger, and `export_trigger_value_to_variable` names one in
 * its `trigger` field. The executable looks the name up among its triggers
 * and logs the effect that names none (`0x177a170`,
 * `effect_impl_variables.h:822`: "uses non-existent trigger"). The 79 names
 * the base game's script writes after `trigger:` are each a trigger of the
 * executable's or a scripted one.
 */
function checkTriggerName(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: string,
  values: readonly ResolvedValue[],
): void {
  // Read for a trigger's value only where a number or a variable is read:
  // `log = "trigger:x"` is text, and logs it.
  const prefixed: string | undefined = readsNumber(values)
    ? /(?:^|\.)trigger:([A-Za-z_][A-Za-z0-9_]*)$/u.exec(value)?.[1]
    : undefined;
  const field: boolean = values.some((rule) => rule.kind === "rule-set-key-reference" && rule.family === "trigger");
  const name: string | undefined = prefixed ?? (field && !isIndirect(value) ? value : undefined);

  if (name === undefined || name.length === 0 || walker.isTrigger(name)) {
    return;
  }

  const exported: boolean = path.split(".").at(-1)?.toLowerCase() === "export_trigger_value_to_variable";

  walker.diagnostics.push({
    severity: prefixed === undefined ? "error" : "warning",
    code: "unknown-trigger",
    message:
      prefixed === undefined
        ? `${key} = ${name} names no trigger: the game has none of that name, and neither it nor this mod defines a scripted one.${exported ? ` It logs "export_trigger_value_to_variable … uses non-existent trigger ${name}" and exports nothing.` : ""}`
        : `${key} = ${value} reads the value of a trigger called ${name}, and there is none: the game has no trigger of that name, and neither it nor this mod defines a scripted one. A value read off nothing is no number.`,
    definition,
    path,
  });
}

/**
 * A value that names a scope through a frame that holds none.
 *
 * `add_trust = { who = root }` inside `every_country` reads each country as
 * `this` and `root` as whoever fired the event. Fired by `on_yearly_pulse`,
 * that is nobody, and the trust is added towards no one.
 */
function checkNamedScope(
  walker: Walker,
  definition: string,
  path: string,
  key: string,
  value: string,
  scope: ScopeState,
): void {
  if (frameOf(scope, value) !== NO_SCOPE) {
    return;
  }

  const head: string = value.split(".")[0] ?? value;

  walker.diagnostics.push({
    severity: "error",
    code: "wrong-scope",
    message: `${key} = ${value} names ${head}, and here ${head} is no scope at all: ${walker.noScope ?? "nothing hands this block one"}. It names nothing.`,
    definition,
    path,
  });
}

/**
 * `inline_script = { … }` has to name the file it pulls in.
 *
 * The block form takes the path under a `script` entry and every other key is a
 * `$PARAM$` substitution. Written without one the game reports `Missing
 * "script" entry in inline script block` to the log and injects nothing — the
 * surrounding definition then loads with a hole in it, which is far harder to
 * notice than a parse failure would have been.
 *
 * The direct form, `inline_script = "economy/cost"`, takes no parameters and is
 * not checked here.
 */
function checkInlineScript(walker: Walker, definition: string, path: string, key: string, value: unknown): void {
  if (!isBlockLike(value) || Array.isArray(value)) {
    return;
  }

  const { keyed } = entriesOf(value);

  if (keyed.some(([name]) => name.toLowerCase() === "script")) {
    return;
  }

  walker.diagnostics.push({
    severity: "error",
    code: "inline-script-missing-script",
    message:
      `${key} written as a block needs a script entry naming the file to inject. ` +
      "Without one the game logs a missing-script error and injects nothing.",
    definition,
    path,
  });
}

/** `gt(500)` as the game would read it: `> 500`. */
function comparisonText(operator: string, value: unknown): string {
  const written: string =
    typeof value === "boolean"
      ? value
        ? "yes"
        : "no"
      : typeof value === "string" || typeof value === "number"
        ? String(value)
        : isRaw(value)
          ? value.text
          : "{ … }";
  return `${operator} ${written}`;
}

/**
 * The values a block holds with no key, against what its items may be.
 *
 * An array is one key holding a list — `prerequisites = { tech_a tech_b }`, or
 * `ship_designs = { { design = … } }` — never the key written once per
 * element; that is what `repeated()` is for. A block with no key, where no
 * item rule takes one, is the mistake of writing `option: [{ … }, { … }]` for
 * two options: the game reads one option holding two blocks with no key, and
 * the event has no options at all.
 */
function checkItems(
  walker: Walker,
  definition: string,
  path: string,
  rules: BlockRules,
  items: readonly unknown[],
  scope: ScopeState,
  compares: boolean,
  meaning: BlockRules | undefined,
): void {
  if (items.length === 0) {
    return;
  }

  // Reported against the key that holds the list, from the block around it; a
  // body that is itself a list is held by the definition.
  const cut: number = path.lastIndexOf(".");
  const key: string = path.length === 0 ? definition : path.slice(cut + 1);
  const around: string = cut < 0 ? "" : path.slice(0, cut);
  const itemRules: BlockRules | undefined =
    rules.items.length === 0 ? undefined : walker.resolver.rulesForValues(rules.items);

  if (items.some((item) => isBlockLike(item)) && !rules.wildcard && (itemRules === undefined || itemRules.scalarOnly)) {
    walker.diagnostics.push({
      severity: "error",
      code: "unexpected-value-list",
      message: `${key} holds blocks with no key of their own — which is what an array writes — and nothing here takes one. To write ${key} once per block, use repeated().`,
      definition,
      path: around,
    });
    return;
  }

  // What an item means, as for a keyed value: only the item rules that apply
  // to this definition. `tags = { … }` names strings in one type and is a list
  // of words in another, and `meaning` is what tells them apart.
  const itemNames: readonly string[] = meaning === undefined ? [] : namedStrings(meaning.items);
  const read: readonly ValueRule[] = meaning !== undefined && meaning.items.length > 0 ? meaning.items : rules.items;

  for (const item of items) {
    if (!isBlockLike(item)) {
      checkItem(walker, definition, around, key, item, read);
      if (typeof item === "string") {
        checkNamedStrings(walker, definition, around, item, itemNames, key, true);
        checkNamedFile(walker, definition, around, key, item, read);
      }
    } else if (itemRules !== undefined) {
      const itemMeaning: BlockRules | undefined =
        meaning === rules
          ? itemRules
          : meaning === undefined || meaning.items.length === 0
            ? undefined
            : walker.resolver.rulesForValues(meaning.items);
      walkBlock(walker, definition, path, itemRules, item, scope, comparesIn(itemRules, compares), itemMeaning);
    }
  }
}

/**
 * The keyed entries of an ordered block that stand right after script nothing
 * here can read — a bare `raw()` — by their place among the keyed entries.
 *
 * `entries([bare(raw("if = { … }")), ["else", { … }]])` writes an `if` and its
 * `else`, and only the second is a key.
 */
function afterOpaque(body: unknown): ReadonlySet<number> {
  const found = new Set<number>();

  if (!isEntries(body)) {
    return found;
  }

  let keyed = 0;
  let pending = false;

  for (const entry of body.entries) {
    if (isBare(entry)) {
      pending ||= isRaw(entry.bare);
      continue;
    }
    if (pending) {
      found.add(keyed);
      pending = false;
    }
    keyed += 1;
  }

  return found;
}

/**
 * An `else` or an `else_if` with no `if` read just before it.
 *
 * A field of the block that is not itself an effect — an option's `name`, its
 * `trigger` — is taken by the block's own reader and never joins the list the
 * `else` is matched against, so it does not come between an `if` and its
 * `else`. Every other key does.
 */
function checkBranch(
  walker: Walker,
  definition: string,
  path: string,
  rules: BlockRules,
  key: string,
  occurrences: readonly unknown[],
  branches: BranchChain,
): void {
  const lowered: string = key.toLowerCase();
  const macro: boolean = walker.macroKeys.has(lowered);

  if (!macro && (rules.literals.has(key) || rules.literals.has(lowered))) {
    return;
  }

  for (const occurrence of occurrences) {
    if (occurrence === undefined || occurrence === null) {
      continue;
    }

    if (branches.next(key)) {
      continue;
    }

    walker.diagnostics.push({
      severity: "error",
      code: "else-without-if",
      message: `${key} does not follow an if or an else_if${path.length === 0 ? "" : ` inside ${path}`}. The game matches an ${lowered} to the if read just before it in the same block; this one has none, so the game logs "Else/else if not following an if or else if" and the branch never runs. An object writes its keys in the order they were added, and entries() keeps an order an object cannot.`,
      definition,
      path,
    });
  }
}

/**
 * Walks one block. `rules` say what is accepted here: every variant's, since
 * which variant a definition is depends on its body. `meaning` says what a
 * value is: only the rules that apply to this definition, carried down from
 * the key above, so a hidden event's `desc = { text = … }` is not read as a
 * string's name although another variant's `desc` block declares `text` one.
 * `undefined` when no rule that applies describes this block.
 */
function walkBlock(
  walker: Walker,
  definition: string,
  path: string,
  rules: BlockRules,
  body: unknown,
  scope: ScopeState,
  compares: boolean,
  meaning: BlockRules | undefined,
): void {
  const { keyed, bare } = entriesOf(body);

  checkItems(walker, definition, path, rules, bare, scope, compares, meaning);

  // An effect or a trigger block is read in order, and an `else` belongs to
  // the `if` read just before it.
  const branches: BranchChain | undefined =
    (rules.families.has("effect") || rules.families.has("trigger")) && !isBranchBody(path) ? branchChain() : undefined;
  const opaque: ReadonlySet<number> = branches === undefined ? new Set<number>() : afterOpaque(body);

  for (const [index, [key, rawValue]] of keyed.entries()) {
    // A bare `raw("if = { … }")` stood just before this key: it may be the
    // `if` an `else` here belongs to.
    if (opaque.has(index)) {
      branches?.unknown();
    }

    if (rawValue === undefined || rawValue === null) {
      continue;
    }

    // `repeated(a, b)` writes the key once per value; each one is checked as if
    // it stood alone, and `gt(1)` compares rather than assigns.
    const occurrences: readonly unknown[] = isRepeated(rawValue) ? rawValue.values : [rawValue];
    const resolution: KeyResolution = walker.resolver.resolve(rules, key);

    if (branches !== undefined) {
      checkBranch(walker, definition, path, rules, key, occurrences, branches);
    }
    const sense: KeyResolution | undefined =
      meaning === undefined ? undefined : meaning === rules ? resolution : walker.resolver.resolve(meaning, key);
    const applicable: readonly ResolvedValue[] =
      sense === undefined || meaning === undefined ? [] : valuesFor(meaning, sense.values, walker.inVariant);

    if (walker.calls !== undefined) {
      recordCalls(walker, walker.calls, definition, resolution, occurrences);
    }

    // A scripted effect or trigger the mod defines runs its body where it is
    // called: in the caller's scope, with the caller's `root`, `prev` and
    // `from`. A fleet's effect inside one called from a ship is as wrong as
    // one written there, and where there is no scope what it reads on `root`
    // is read on nothing. The body is checked on its own as well, where its
    // scope is not known, so only what the caller's scope adds is kept.
    if (scope.current !== undefined || scope.root === NO_SCOPE) {
      followCalls(walker, definition, path.length === 0 ? key : `${path}.${key}`, resolution, scope);
    }

    // A stage of a situation is written under the key of its own name.
    if (sense?.localisationKey === true) {
      const named: string | undefined = localisationKeyIn(key);
      if (named !== undefined) {
        checkNamedString(walker, definition, path, named, "is written as a key here and so names a string");
      }
    }

    if (!resolution.accepted) {
      const where: string = path.length === 0 ? "" : ` inside ${path}`;
      // A key the game used to read here and now reads somewhere else.
      const moved: string | undefined = movedFields[`${walker.type}.${path.length === 0 ? "" : `${path}.`}${key}`];
      walker.diagnostics.push({
        severity: "error",
        code: rules.families.has("modifier") ? "unknown-modifier" : "unknown-field",
        message: rules.families.has("modifier")
          ? `${key} is not a modifier${where}, so the game would drop it silently.`
          : `${key} is not a key${where}. The game ignores what it does not know, so this would do nothing.${moved === undefined ? "" : ` ${moved}`}`,
        definition,
        path,
      });
      continue;
    }

    // One block where a value belongs is enough to wreck the definition, and
    // saying so once per key is the useful report.
    let reportedBlock = false;

    for (const occurrence of occurrences) {
      if (occurrence === undefined || occurrence === null) {
        continue;
      }

      const value: unknown = isCompared(occurrence) ? occurrence.value : occurrence;

      // Outside a trigger the reader keeps the operator and the handler never
      // looks at it. The few keys vanilla does compare there — a spawned
      // system's distances, the module type a starbase loses, a special
      // project's requirements — are declared as comparing.
      if (isCompared(occurrence) && occurrence.operator !== "=" && !compares && !resolution.comparable) {
        walker.diagnostics.push({
          severity: "error",
          code: "unexpected-comparison",
          message: `${key} ${comparisonText(occurrence.operator, value)} compares, and nothing here reads a comparison: outside a trigger the game takes the value and not the operator, as if it said ${key} = ${comparisonText("", value).trim()}.`,
          definition,
          path,
        });
      }

      // What the value names, by the rules of this definition's own variants
      // where any apply: a rule of another variant that takes any word would
      // otherwise excuse a reference this one has to resolve.
      const read: readonly ResolvedValue[] = applicable.length > 0 ? applicable : resolution.values;

      checkValue(walker, definition, path, key, value, resolution, read);
      checkScope(walker, definition, path, key, resolution, scope);

      if (typeof value === "string") {
        checkTargetScope(walker, definition, path, key, value, read, scope);
        checkTriggerName(walker, definition, path, key, value, resolution.values);
      }

      if (typeof value === "string" && namesScope(applicable)) {
        checkNamedScope(walker, definition, path, key, value, scope);
      }

      if (typeof value === "string") {
        checkNamedStrings(walker, definition, path, value, namedStrings(applicable), key, false);
        checkNamedFile(walker, definition, path, key, value, read);
      }

      if (walker.macroKeys.has(key.toLowerCase())) {
        checkInlineScript(walker, definition, path, key, value);
      }

      if (!isBlockLike(value) || resolution.values.length === 0) {
        continue;
      }

      const child: BlockRules = walker.resolver.rulesForValues(resolution.values);

      // Where every rule takes a single value, the handler reads the token
      // after `=` as that value whatever it is. It takes `{` itself — an event
      // titled with a block shows "{" — and the block's contents are read as if
      // they stood beside the key, until its closing brace ends the block
      // around it early.
      if (child.scalarOnly) {
        if (!reportedBlock) {
          walker.diagnostics.push({
            severity: "error",
            code: "unexpected-block",
            message: `${key} takes a single value, not a block. The game takes the "{" itself as the value (an event title written this way reads "{"), reads what the block holds as keys beside ${key}, and its closing brace closes ${path.length === 0 ? "the definition" : path} early.`,
            definition,
            path,
          });
          reportedBlock = true;
        }
        continue;
      }

      const childMeaning: BlockRules | undefined =
        applicable.length === 0
          ? undefined
          : meaning === rules && applicable.length === resolution.values.length
            ? child
            : walker.resolver.rulesForValues(applicable);

      walkBlock(
        walker,
        definition,
        path.length === 0 ? key : `${path}.${key}`,
        child,
        value,
        applyScope(scope, resolution.scope),
        comparesIn(child, compares),
        childMeaning,
      );
    }
  }
}

/**
 * The scalar values an event list holds: `events = { a b }`, or the weighted
 * `random_events = { 10 = a }`. A list written with `raw()` is the same list
 * once parsed, as the game reads what the emitter writes.
 */
function listedEvents(value: unknown, weighted: boolean): readonly string[] {
  if (isRaw(value)) {
    const read: LoadValue | undefined = loadValueOf(value);
    return read?.kind !== "block"
      ? []
      : read.entries
          .filter((entry) => (entry.key !== undefined) === weighted)
          .flatMap((entry) => (entry.value.kind === "scalar" ? [entry.value.text] : []));
  }

  const { keyed, bare } = entriesOf(value);
  const listed: readonly unknown[] = weighted ? keyed.flatMap(([, item]) => occurrencesOf(item)) : bare;
  return listed.filter((item): item is string => typeof item === "string");
}

/** A raw value this cannot read as a block: what it lists is not known. */
function isUnreadableRaw(value: unknown): boolean {
  return occurrencesOf(value).some((occurrence) => isRaw(occurrence) && loadValueOf(occurrence)?.kind !== "block");
}

/** Which events each of the mod's on_actions lists, the same on_action written twice counted together. */
function onActionListings(definitions: readonly DefinitionRecord[]): ReadonlyMap<string, readonly string[]> {
  const listings = new Map<string, string[]>();

  for (const definition of definitions) {
    if (definition.type !== "on_action") {
      continue;
    }

    const listed: string[] = listings.get(definition.id) ?? [];

    for (const [key, value] of entriesOf(definition.body).keyed) {
      for (const occurrence of occurrencesOf(value)) {
        if (key === "events" || key === "random_events") {
          listed.push(...listedEvents(occurrence, key === "random_events"));
        }
      }
    }

    listings.set(definition.id, listed);
  }

  return listings;
}

/** Counts every scalar a value holds, at any depth. */
function countScalars(value: unknown, into: Map<string, number>): void {
  if (typeof value === "string") {
    into.set(value, (into.get(value) ?? 0) + 1);
    return;
  }

  if (isRepeated(value)) {
    for (const item of value.values) {
      countScalars(item, into);
    }
    return;
  }

  if (isCompared(value)) {
    countScalars(value.value, into);
    return;
  }

  if (isRaw(value)) {
    countDocument(parse(value.text).document.entries, into);
    return;
  }

  if (!isBlockLike(value)) {
    return;
  }

  const { keyed, bare } = entriesOf(value);

  for (const item of bare) {
    countScalars(item, into);
  }

  for (const [, item] of keyed) {
    countScalars(item, into);
  }
}

function countDocument(entries: readonly EntryNode[], into: Map<string, number>): void {
  for (const entry of entries) {
    if (entry.kind === NodeKind.Scalar) {
      into.set(String(entry.value), (into.get(String(entry.value)) ?? 0) + 1);
    } else if (entry.kind === NodeKind.Block) {
      countDocument(entry.entries, into);
    } else if (entry.kind === NodeKind.Assignment) {
      countDocument([entry.value], into);
    } else if (entry.kind === NodeKind.OptionalBlock) {
      // `[[PARAM] … ]` holds script that runs when the parameter is set.
      countDocument(entry.entries, into);
    } else if (entry.kind === NodeKind.PrefixedBlock) {
      countDocument(entry.block.entries, into);
    }
  }
}

/**
 * Every name the mod writes anywhere but in an on_action's event list.
 *
 * An event named here may be fired by a `country_event = { id = … }`, and an
 * on_action named here by a `fire_on_action`, either of them from a scope.
 * The mod's raw files count as well, since nothing here can read what they do.
 */
function mentions(
  definitions: readonly DefinitionRecord[],
  files: readonly RawFileRecord[],
): ReadonlyMap<string, number> {
  const counted = new Map<string, number>();

  for (const definition of definitions) {
    // An on_action written wholly with `raw()` lists what this cannot see, so
    // every name in it counts as a mention.
    if (definition.type !== "on_action" || isRaw(definition.body)) {
      countScalars(definition.body, counted);
      continue;
    }

    // An event list is listing, not firing, unless it cannot be read: then
    // what it lists might be anything, and naming is the safe reading.
    for (const [key, value] of entriesOf(definition.body).keyed) {
      if ((key !== "events" && key !== "random_events") || isUnreadableRaw(value)) {
        countScalars(value, counted);
      }
    }
  }

  for (const file of files) {
    countDocument(parse(file.contents).document.entries, counted);
  }

  // Listed on_actions are names too, but listing is not firing.
  for (const onAction of scopelessOnActions) {
    if (definitions.some((definition) => definition.type === "on_action" && definition.id === onAction)) {
      counted.set(onAction, counted.get(onAction) ?? 0);
    }
  }

  return counted;
}

/** Whether a block is the trigger `{ always = no }`, which never holds. */
function isNever(value: unknown): boolean {
  const { keyed, bare } = entriesOf(value);
  const only = keyed[0];
  return (
    bare.length === 0 &&
    keyed.length === 1 &&
    only !== undefined &&
    only[0].toLowerCase() === "always" &&
    (only[1] === false || (typeof only[1] === "string" && only[1].toLowerCase() === "no"))
  );
}

/** The fields a definition writes at its top level, as a variant predicate reads them. */
function variantSubject(definition: DefinitionRecord): VariantSubject {
  const fields = new Map<string, FieldOccurrence[]>();

  for (const [key, value] of entriesOf(definition.body).keyed) {
    const bucket: FieldOccurrence[] = fields.get(key.toLowerCase()) ?? [];

    for (const occurrence of occurrencesOf(value)) {
      const read: unknown = isCompared(occurrence) ? occurrence.value : occurrence;
      // Left `undefined` or `null` is not written, as the walk reads it.
      if (read === undefined || read === null) {
        continue;
      }
      bucket.push(
        typeof read === "boolean"
          ? { kind: "scalar", text: read ? "yes" : "no" }
          : typeof read === "string" || typeof read === "number"
            ? { kind: "scalar", text: String(read) }
            : { kind: "block", never: isBlockLike(read) && isNever(read) },
      );
    }

    fields.set(key.toLowerCase(), bucket);
  }

  return {
    rootKey: definition.blockKey ?? definition.id,
    occurrences: (field: string) => fields.get(field.toLowerCase()) ?? [],
  };
}

/** The arguments a call passes, as one string: two calls that pass the same have the same one. */
function argumentsOf(value: unknown): string {
  if (!isBlockLike(value) || Array.isArray(value)) {
    return "";
  }
  return entriesOf(value)
    .keyed.map(
      ([key, passed]) =>
        `${key}=${typeof passed === "object" && passed !== null ? JSON.stringify(passed) : String(passed)}`,
    )
    .sort(compareOrdinal)
    .join("\u0001");
}

/**
 * Notes each call of a scripted effect or trigger of the mod's own that a key
 * resolved as: the key is one where effects, or triggers, are read, and names
 * one. A key that only spells the same where something else is read is no call.
 */
function recordCalls(
  walker: Walker,
  calls: ScriptedCall[],
  definition: string,
  resolution: KeyResolution,
  occurrences: readonly unknown[],
): void {
  const noted = new Set<string>();

  for (const value of resolution.values) {
    if (value.kind !== "scripted-call") {
      continue;
    }
    const callee: string = `${value.family}:${value.callee}`;
    // The scalar call and the call with parameters are two rules for one callee.
    if (noted.has(callee) || !walker.scripted.has(callee)) {
      continue;
    }
    noted.add(callee);
    for (const occurrence of occurrences) {
      if (occurrence !== undefined && occurrence !== null) {
        calls.push({ callee, caller: walker.caller, callerName: definition, arguments: argumentsOf(occurrence) });
      }
    }
  }
}

/** Stands for the place a body was called from, in what is kept of reading it there. */
const CALLED_FROM = "\u0001";

/** Reads each mod-defined scripted effect or trigger a key calls, in the scope it is called in. */
function followCalls(
  walker: Walker,
  definition: string,
  path: string,
  resolution: KeyResolution,
  scope: ScopeState,
): void {
  // The scalar call and the call with parameters are two rules for one callee.
  const followed = new Set<string>();

  for (const value of resolution.values) {
    if (value.kind !== "scripted-call") {
      continue;
    }

    const callee: string = `${value.family}:${value.callee}`;
    if (followed.has(callee)) {
      continue;
    }
    followed.add(callee);
    const record: DefinitionRecord | undefined = walker.scripted.get(callee);
    const type: DefinitionType | undefined = walker.model.definitionTypes.find(
      (candidate) => candidate.id === `scripted_${value.family}`,
    );

    if (record === undefined || type === undefined) {
      continue;
    }

    const inScope: string = [callee, scope.current, scope.root, scope.prev, scope.from].join("|");
    let found: readonly ValidationDiagnostic[] | undefined = walker.followed.get(inScope);

    if (found === undefined) {
      // Noted before it is read: one that calls itself, or is called back by
      // what it calls, comes round to the same scope and stops there. In
      // another scope it is another reading, and is made.
      walker.followed.set(inScope, []);
      const sink: ValidationDiagnostic[] = [];
      const rules: BlockRules = walker.resolver.rulesForType(type);
      walkBlock(
        // Its own account of the strings found missing, as well: what this walk
        // reports is thrown away but for the scopes, and a key it marked as
        // reported would never be reported where the caller names it too.
        { ...walker, diagnostics: sink, unlocalised: new Set(walker.unlocalised), calls: undefined },
        definition,
        CALLED_FROM,
        rules,
        record.body,
        scope,
        comparesIn(rules, value.family === "trigger"),
        rules,
      );
      found = sink.filter((diagnostic) => diagnostic.code === "wrong-scope");
      walker.followed.set(inScope, found);
    }

    for (const relative of found) {
      const diagnostic: ValidationDiagnostic = { ...relative, path: relative.path.replace(CALLED_FROM, `${path}>`) };
      if (!walker.diagnostics.some((seen) => sameDiagnostic(seen, diagnostic))) {
        walker.diagnostics.push(diagnostic);
      }
    }
  }
}

function sameDiagnostic(left: ValidationDiagnostic, right: ValidationDiagnostic): boolean {
  return (
    left.definition === right.definition &&
    left.path === right.path &&
    left.code === right.code &&
    left.message === right.message
  );
}

/**
 * The base game's files this mod ships a file of its own in place of, by
 * directory and in the base game's spelling.
 *
 * A file of the same name replaces the base game's whole file, and every
 * definition that file held is gone with it — whether the mod's file is a
 * definition's, a raw file or an asset. Folded as `emit` folds a collision:
 * `Events/X.txt` stands in for `events/x.txt` wherever the filesystem folds.
 */
function replacedVanillaFiles(mod: Mod): ReadonlyMap<string, ReadonlySet<string>> {
  const replaced = new Map<string, Set<string>>();

  const note = (written: string | undefined): void => {
    if (written === undefined) {
      return;
    }

    const path: string = normalisedPath(written);
    const slash: number = path.lastIndexOf("/");
    const directory: string = slash < 0 ? "" : path.slice(0, slash);
    const name: string = path.slice(slash + 1).toLowerCase();
    const shipped: string | undefined = vanillaFilesIn(directory).find((other) => other.toLowerCase() === name);

    if (shipped !== undefined) {
      const bucket: Set<string> = replaced.get(directory) ?? new Set<string>();
      bucket.add(shipped);
      replaced.set(directory, bucket);
    }
  };

  for (const file of mod.files) {
    note(file.path);
  }
  for (const asset of mod.assets) {
    note(asset.path);
  }
  for (const definition of mod.definitions) {
    note(definitionFilePath(mod.options, definition));
  }

  return replaced;
}

/** `a.txt, b.txt, c.txt and 4 more`: a list short enough to read. */
function someOf(names: readonly string[]): string {
  const shown: readonly string[] = names.slice(0, 3);
  return names.length > shown.length
    ? `${shown.join(", ")} and ${String(names.length - shown.length)} more`
    : shown.join(", ");
}

/** `an event`, `a building`: a type's id with its article. */
function withArticle(type: string): string {
  return `${/^[aeiou]/iu.test(type) ? "an" : "a"} ${type}`;
}

/**
 * A file name that sorts before every one of the others, in the byte order
 * the game reads a directory in: the name itself behind the shortest run of
 * zeros that does, or behind `!` where the base game's own names start lower
 * than any digit.
 */
function nameReadFirst(name: string, others: readonly string[]): string {
  for (const prefix of ["00_", "000_", "0000_", "00000_"]) {
    if (readOrder(`${prefix}${name}`, others) === -1) {
      return `${prefix}${name}`;
    }
  }

  return `!_${name}`;
}

/** The line the game logs for an id, from the format it prints it with. */
function logged(format: string, id: string): string {
  return format.replace(", using the one at %s", "").replace("%s", id);
}

/** What happens to the second definition of an id, by which one the game keeps. */
function duplicateMessage(definition: DefinitionRecord, precedence: DefinitionPrecedence): string {
  const twice: string = `${definition.id} is defined more than once as ${withArticle(definition.type)}`;

  switch (precedence) {
    case "first":
      return `${twice}. The game keeps the first one it reads and drops every later one, logging "${logged(firstDefinitionWins[definition.type] ?? "", definition.id)}".`;
    case "last":
      return `${twice}; only the last one the game reads loads, and it logs "${logged(LAST_DEFINITION_LOG, definition.id)}" for it.`;
    default:
      return `${twice}, and the game keeps one of them.`;
  }
}

/**
 * A definition of an id the base game already uses.
 *
 * Which of the two the game keeps is decided by the order it reads them in,
 * and that by the names of their files: files of a directory are read in the
 * order of their names, the base game's and a mod's alike. Where the game
 * keeps the last definition, the default file — which sorts after every one
 * of the base game's — replaces the base game's; where it keeps the first,
 * the same file is the one place such a definition does nothing.
 */
function vanillaOverride(
  mod: Mod,
  definition: DefinitionRecord,
  precedence: DefinitionPrecedence,
  replaced: ReadonlyMap<string, ReadonlySet<string>>,
): ValidationDiagnostic {
  const base = { definition: definition.id, path: "" };
  const what: string = `${definition.id} is ${withArticle(definition.type)} the base game defines`;

  if (precedence !== "first" && precedence !== "last") {
    return {
      ...base,
      severity: "warning",
      code: "replaces-vanilla-definition",
      message: `${what} as well, and the game keeps one of the two.`,
    };
  }

  const line: string = logged(
    precedence === "first" ? (firstDefinitionWins[definition.type] ?? "") : LAST_DEFINITION_LOG,
    definition.id,
  );
  const path: string | undefined = definitionFilePath(mod.options, definition);
  const slash: number = path === undefined ? -1 : path.lastIndexOf("/");
  const name: string = path === undefined ? "" : path.slice(slash + 1);
  const directory: string = path === undefined || slash < 0 ? "" : path.slice(0, slash);
  const dot: number = name.lastIndexOf(".");
  const extension: string = dot < 0 ? "" : name.slice(dot).toLowerCase();
  // Only the files the game reads the type from take part in the order.
  const others: readonly string[] = vanillaFilesIn(directory).filter((other) =>
    other.toLowerCase().endsWith(extension),
  );
  const kept: string = `the game keeps the ${precedence} ${definition.type} of an id it reads`;
  // The base game's files in this directory that the mod ships its own in
  // place of: this definition's file, a raw file, another definition's. What
  // such a file defined is gone with it, and the index does not say which
  // file defined which id, so the base game's definition may be gone too.
  const gone: readonly string[] = others.filter((other) => replaced.get(directory)?.has(other) === true);

  if (gone.length > 0) {
    return {
      ...base,
      severity: "warning",
      code: "replaces-vanilla-definition",
      message: `${what}, and ${kept}. This mod replaces ${someOf(gone)} in ${directory}: if the base game defined ${definition.id} there, this definition is the only one left; if not, it counts only if its file is read ${precedence === "first" ? "before" : "after"} the base game's file that defines it.`,
    };
  }

  const order: -1 | 0 | 1 = path === undefined || others.length === 0 ? 0 : readOrder(name, others);
  const where: string = `${path ?? name} is read ${order === -1 ? "before" : "after"} every file of the base game in ${directory}`;

  if (order === 0) {
    return {
      ...base,
      severity: "warning",
      code: "replaces-vanilla-definition",
      message: `${what}, and ${kept}: this one counts only if its file is read ${precedence === "first" ? "before" : "after"} the base game's file that defines ${definition.id}. Files are read in the order of their names.`,
    };
  }

  // Read on the side the game keeps: this one replaces the base game's.
  if ((precedence === "first") === (order === -1)) {
    return {
      ...base,
      severity: "warning",
      code: "replaces-vanilla-definition",
      message: `${what}; this replaces it, since ${where} and ${kept}. It logs "${line}".`,
    };
  }

  return {
    ...base,
    severity: "error",
    code: "ignored-vanilla-override",
    message:
      precedence === "first"
        ? `${what}, and ${kept}. ${where}, so this definition is dropped and the game logs "${line}". To replace the base game's, write it to a file whose name sorts before the base game's, such as defineIn("${definition.type}", "${nameReadFirst(name, others)}", …), or replace the file that defines it.`
        : `${what}, and ${kept}. ${where}, so the base game's definition is read over this one and the game logs "${line}". To replace the base game's, write it to a file whose name sorts after the base game's, as the default file's does.`,
  };
}

/** Where a definition's file stands among the base game's files of its directory. */
function placeAmongVanilla(
  mod: Mod,
  definition: DefinitionRecord,
  replaced: ReadonlyMap<string, ReadonlySet<string>>,
): {
  readonly path: string | undefined;
  readonly directory: string;
  readonly gone: readonly string[];
  readonly order: -1 | 0 | 1;
} {
  const path: string | undefined = definitionFilePath(mod.options, definition);
  const slash: number = path === undefined ? -1 : path.lastIndexOf("/");
  const name: string = path === undefined ? "" : path.slice(slash + 1);
  const directory: string = path === undefined || slash < 0 ? "" : path.slice(0, slash);
  const dot: number = name.lastIndexOf(".");
  const extension: string = dot < 0 ? "" : name.slice(dot).toLowerCase();
  const others: readonly string[] = vanillaFilesIn(directory).filter((other) =>
    other.toLowerCase().endsWith(extension),
  );
  const gone: readonly string[] = others.filter((other) => replaced.get(directory)?.has(other) === true);

  return {
    path,
    directory,
    gone,
    order: path === undefined || others.length === 0 || gone.length > 0 ? 0 : readOrder(name, others),
  };
}

/** The keys a body writes at its own level, lower-cased, each once and in written order. */
function writtenKeys(body: LoadBlock): readonly string[] {
  return [...new Set(body.entries.flatMap((entry) => (entry.key === undefined ? [] : [entry.key.toLowerCase()])))];
}

/** `income and pops`, `income, focus and pops`. */
function joinedNames(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1) ?? ""}`;
}

/**
 * A definition of an id the base game uses, in a directory where the game
 * reads the second definition of an id into the first.
 *
 * Nothing is replaced and nothing is logged: every field this definition
 * writes is read again on top of what the base game's wrote, and what it
 * leaves out keeps the base game's value. Which of the two is read on top
 * of the other is decided by the names of their files, as everywhere.
 *
 * An economic plan that only adds subplans is the use its directory was made
 * for, and is told nothing.
 */
function vanillaOverlay(
  mod: Mod,
  definition: DefinitionRecord,
  replaced: ReadonlyMap<string, ReadonlySet<string>>,
): readonly ValidationDiagnostic[] {
  const base = { definition: definition.id, path: "" };
  const place = placeAmongVanilla(mod, definition, replaced);
  const what: string = `${definition.id} is ${withArticle(definition.type)} the base game defines, and the game reads a second ${definition.type} of an id into the first rather than in its place`;
  const order: string =
    place.gone.length > 0
      ? `This mod replaces ${someOf(place.gone)} in ${place.directory}: if the base game defined ${definition.id} there, this definition is the only one left.`
      : place.order === 1
        ? `${place.path ?? "Its file"} is read after every file of the base game in ${place.directory}, so where both write a field it is this one's that is read last.`
        : place.order === -1
          ? `${place.path ?? "Its file"} is read before every file of the base game in ${place.directory}, so where both write a field it is the base game's that is read last, over this one's.`
          : "Where both write a field, the one whose file is read last is read over the other; files are read in the order of their names.";

  if (definition.type !== "economic_plan") {
    return [
      {
        ...base,
        severity: "warning",
        code: "overlays-vanilla-definition",
        message: `${what}, and logs nothing: every field written here is read again on top of what the base game wrote, and a field left out keeps the base game's value. ${order} To replace the definition whole, replace the file that defines it.`,
      },
    ];
  }

  const body: LoadBlock = loadBlockOf(definition.body);
  const diagnostics: ValidationDiagnostic[] = [];
  const theirs: ReadonlySet<string> =
    place.gone.length > 0 || !Object.hasOwn(vanillaEconomicPlanSubplans, definition.id)
      ? new Set<string>()
      : new Set(vanillaEconomicPlanSubplans[definition.id]);

  for (const subplan of subplansOf(body)) {
    if (subplan.indirect || !theirs.has(subplan.name)) {
      continue;
    }
    const kept: string =
      place.order === 1
        ? "this one, read after the base game's, is put in its place"
        : place.order === -1
          ? "the base game's, read after this one, is put in this one's place"
          : "whichever of the two is read last is put in the other's place";
    diagnostics.push({
      definition: definition.id,
      path: "subplan",
      severity: "warning",
      code: "replaces-vanilla-subplan",
      message: `${subplan.name.length === 0 ? "A subplan with no set_name" : `set_name = ${JSON.stringify(subplan.name)}`} is ${subplan.name.length === 0 ? "what" : "the name of a subplan"} the base game's ${definition.id} already holds${subplan.name.length === 0 ? " one of" : ""}. The game keeps the subplans of a plan by name: ${kept}, and it logs "Duplicate AI subplan '${subplan.name}' found in ${definition.id}". To add a subplan instead, give it a name the base game's has not got.`,
    });
  }

  const over: readonly string[] = writtenKeys(body).filter((key) => key !== "subplan" && key !== "inline_script");

  if (over.length > 0) {
    const tables: readonly string[] = over.filter((key) => key === "income" || key === "focus");
    const how: string =
      tables.length === 0
        ? ""
        : ` ${joinedNames(tables)} ${tables.length === 1 ? "is" : "are"} read resource by resource, so a resource not named here keeps the other definition's number.`;
    diagnostics.push({
      ...base,
      severity: "warning",
      code: "overlays-vanilla-definition",
      message: `${what}: its subplans are added to the plan, and ${joinedNames(over)} ${over.length === 1 ? "is" : "are"} read on top of the base game's.${how} ${order} To replace the plan whole, replace the file that defines it.`,
    });
  }

  return diagnostics;
}

/**
 * A subplan an earlier definition of the same plan in this mod already holds.
 *
 * The same mechanism as two subplans of one name in one definition: the plan
 * the game ends up with is one plan, whichever definitions its subplans came
 * from, and it keeps one subplan of a name.
 */
function subplansReadTwice(
  definition: DefinitionRecord,
  held: Map<string, Set<string>>,
): readonly ValidationDiagnostic[] {
  const earlier: Set<string> = held.get(definition.id) ?? new Set<string>();
  const subplans: readonly Subplan[] = subplansOf(loadBlockOf(definition.body));
  const diagnostics: ValidationDiagnostic[] = [];

  for (const subplan of subplans) {
    if (!subplan.indirect && earlier.has(subplan.name)) {
      diagnostics.push({
        definition: definition.id,
        path: "subplan",
        severity: "error",
        code: "duplicate-subplan",
        message: `${subplan.name.length === 0 ? "A subplan with no set_name" : `set_name = ${JSON.stringify(subplan.name)}`} is also written in another definition of ${definition.id} in this mod. The game reads every definition of a plan into one plan and keeps one subplan of a name${subplan.name.length === 0 ? ", no name being a name like any other" : ""}: the last one read is left, and it logs "Duplicate AI subplan '${subplan.name}' found in ${definition.id}" for the other. Give every subplan a set_name of its own.`,
      });
    }
  }

  for (const subplan of subplans) {
    if (!subplan.indirect) {
      earlier.add(subplan.name);
    }
  }
  held.set(definition.id, earlier);

  return diagnostics;
}

/**
 * An economic plan of the mod's own that sets no income to aim for.
 *
 * Once the plans are read each is checked (`0xb54e30`), and one whose own
 * `income` names no resource with a number other than zero is logged as `AI
 * Economic Plan '%s' does not have any income goals!`
 * (`ai_economic_strategy.cpp:3201`). Income is what the AI measures a plan
 * by, and a subplan's does not count here: the check reads the plan's own
 * table. Asked of the plan the game ends up with, so of every definition of it
 * together, and not of a plan the base game defines, whose income is there.
 */
function plansWithoutIncome(
  definitions: readonly DefinitionRecord[],
  hidden: ReadonlySet<string>,
): readonly ValidationDiagnostic[] {
  // By plan: whether the last number each resource of its income was given is
  // other than zero, the definitions read one into the next as the game reads
  // them; `undefined` once a definition holds script this cannot read.
  const goals = new Map<string, Map<string, boolean> | undefined>();
  const theirs = new Set<string>();

  for (const definition of definitions) {
    if (definition.type !== "economic_plan") {
      continue;
    }
    if (!hidden.has(definition.directory) && Object.hasOwn(vanillaEconomicPlanSubplans, definition.id)) {
      theirs.add(definition.id);
      continue;
    }
    if (goals.has(definition.id) && goals.get(definition.id) === undefined) {
      continue;
    }

    const body: LoadBlock = loadBlockOf(definition.body);
    const table: Map<string, boolean> = goals.get(definition.id) ?? new Map<string, boolean>();
    let readable: boolean = !body.open;

    for (const entry of body.entries) {
      if (entry.key?.toLowerCase() !== "income") {
        continue;
      }
      if (entry.value.kind !== "block" || entry.value.open) {
        readable = false;
        break;
      }
      for (const goal of entry.value.entries) {
        if (goal.key !== undefined) {
          // A number written out is zero or is not; `@x` may be either, and is
          // given the benefit of the doubt.
          table.set(
            goal.key.toLowerCase(),
            goal.value.kind !== "scalar" || !/^-?0*(?:\.0*)?$/u.test(goal.value.text.trim()),
          );
        }
      }
    }

    goals.set(definition.id, readable ? table : undefined);
  }

  return [...goals]
    .filter(([id, table]) => !theirs.has(id) && table !== undefined && ![...table.values()].some(Boolean))
    .map(([id]) => ({
      definition: id,
      path: "",
      severity: "warning" as const,
      code: "missing-income-goal",
      message: `${id} sets no income to aim for at its own level, and the game logs "AI Economic Plan '${id}' does not have any income goals!". A plan is fulfilled when the empire's income covers its own income, which a subplan's does not stand in for: write income = { … } in the plan itself.`,
    }));
}

/** The text of every `raw()` a body holds, at any depth. */
function rawTexts(value: unknown, into: string[]): void {
  if (isRaw(value)) {
    into.push(value.text);
    return;
  }
  if (isRepeated(value)) {
    for (const item of value.values) {
      rawTexts(item, into);
    }
    return;
  }
  if (isCompared(value)) {
    rawTexts(value.value, into);
    return;
  }
  if (!isBlockLike(value)) {
    return;
  }
  const { keyed, bare } = entriesOf(value);
  for (const item of bare) {
    rawTexts(item, into);
  }
  for (const [, item] of keyed) {
    rawTexts(item, into);
  }
}

const SCRIPTED_VARIABLES = "common/scripted_variables";

/**
 * The `@name`s a mod declares for every file of the game.
 *
 * A file in `common/scripted_variables` declares variables that any script
 * file may read, and the reader keeps the first of a name it is given
 * (`0x1bacb50` in the 4.5.2 executable, `reader.cpp:209`): a second `@name`
 * is logged as `Variable name %s is already taken` and its value is not read.
 * That is the other way round from most of `common`, where the last
 * definition is the one kept. So a mod changes one of the base game's 2,908
 * by declaring it in a file read before the base game's — and one declared in
 * a file read after is the one refused, with the base game's value unchanged
 * and nothing but that line to say so.
 *
 * A name the base game does not declare is the mod's own, to use. One that
 * nothing in the mod reads is no use to anything: the game reads a variable
 * only where a file names it, so a name misspelled where it is declared
 * changes nothing and breaks nothing.
 */
function scriptedVariables(
  mod: Mod,
  parsed: ReadonlyMap<string, Document>,
  counted: ReadonlyMap<string, number>,
  hidden: ReadonlySet<string>,
): readonly ValidationDiagnostic[] {
  const declared = new Set(vanillaScriptedVariables);
  // A directory named in `replace_path` is one the game reads no base-game
  // file from: none of its variables is declared before the mod's, or at all.
  const replaced: boolean = hidden.has(SCRIPTED_VARIABLES);
  const theirs: readonly string[] = replaced
    ? []
    : vanillaFilesIn(SCRIPTED_VARIABLES).filter((name) => name.toLowerCase().endsWith(".txt"));
  const diagnostics: ValidationDiagnostic[] = [];
  let texts: string[] | undefined;

  for (const [written, document] of parsed) {
    const path: string = normalisedPath(written);
    const slash: number = path.lastIndexOf("/");

    if (slash < 0 || path.slice(0, slash) !== SCRIPTED_VARIABLES) {
      continue;
    }

    const name: string = path.slice(slash + 1);
    const order: -1 | 0 | 1 = theirs.length === 0 ? 0 : readOrder(name, theirs);

    for (const entry of document.entries) {
      if (entry.kind !== NodeKind.Assignment) {
        continue;
      }

      const variable: string = String(entry.key.value);

      if (!variable.startsWith("@")) {
        continue;
      }

      const base = { definition: variable, path: "" };

      if (declared.has(variable) && replaced) {
        // The base game's own files still read it, and now get this value.
        continue;
      }

      if (declared.has(variable)) {
        const kept: string = `${variable} is a variable the base game declares in ${SCRIPTED_VARIABLES}, and the game keeps the first value of a name it reads`;
        diagnostics.push(
          order === -1
            ? {
                ...base,
                severity: "warning",
                code: "replaces-vanilla-variable",
                message: `${kept}: ${path} is read before every file of the base game there, so this is the value every script gets. The game logs "Variable name ${variable} is already taken" when it reaches the base game's own.`,
              }
            : order === 1
              ? {
                  ...base,
                  severity: "error",
                  code: "ignored-vanilla-override",
                  message: `${kept}. ${path} is read after every file of the base game there, so this value is refused, the base game's stays, and the game logs "Variable name ${variable} is already taken". To change it, declare it in a file whose name sorts before the base game's, such as ${nameReadFirst(name, theirs)}.`,
                }
              : {
                  ...base,
                  severity: "warning",
                  code: "replaces-vanilla-variable",
                  message: `${kept}: this one counts only if ${path} is read before the base game's file that declares it. Files are read in the order of their names.`,
                },
        );
        continue;
      }

      const bare: string = variable.slice(1);
      texts ??= (() => {
        const all: string[] = mod.files.map((file) => file.contents);
        for (const definition of mod.definitions) {
          rawTexts(definition.body, all);
        }
        return all;
      })();
      // Read as a value, `cost = @name`, or inside inline maths, where it is
      // written without its `@`: `@[ name * 2 ]`.
      const inMaths = new RegExp(
        `@\\\\?\\[[^\\]]*(?<![A-Za-z0-9_])${bare.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![A-Za-z0-9_])`,
        "u",
      );
      if ((counted.get(variable) ?? 0) === 0 && !texts.some((text) => inMaths.test(text))) {
        diagnostics.push({
          ...base,
          severity: "warning",
          code: "unused-scripted-variable",
          message: `${variable} is declared in ${path} for every file of the game, and nothing in this mod reads it. The base game declares no variable of that name, so no file of its own reads it either: if it was meant to change one of the base game's, the name is not one of them.`,
        });
      }
    }
  }

  return diagnostics;
}

export function validate(mod: Mod, options: ValidationOptions = {}): readonly ValidationDiagnostic[] {
  const model: SchemaModel = options.model ?? schema;
  const diagnostics: ValidationDiagnostic[] = [];
  const languages: string[] = [];
  for (const name of options.languages ?? ["l_english"]) {
    const language: string = name.startsWith("l_") ? name : `l_${name}`;
    if (!LOCALISATION_LANGUAGES.includes(language)) {
      diagnostics.push({
        severity: "error",
        code: "unknown-language",
        message: `${name} is not a language the game reads, so no string was looked for in it. It reads ${LOCALISATION_LANGUAGES.join(", ")}.`,
        definition: "languages",
        path: "",
      });
    } else if (!languages.includes(language)) {
      languages.push(language);
    }
  }
  // As the descriptor writes them: one separator, no trailing one.
  const hiddenDirectories: ReadonlySet<string> = new Set(
    (mod.options.replacePaths ?? []).map((path) => normalisedPath(path)),
  );
  const replacedFiles: ReadonlyMap<string, ReadonlySet<string>> = replacedVanillaFiles(mod);
  const strings = new Map<string, Set<string>>();
  const seen = new Set<string>();

  const dependencies: readonly Mod[] = options.dependencies ?? [];
  const declared: readonly string[] = mod.options.dependencies ?? [];

  for (const dependency of dependencies) {
    if (!declared.includes(dependency.options.name)) {
      diagnostics.push({
        severity: "warning",
        code: "undeclared-dependency",
        message: `This mod is checked against what ${dependency.options.name} defines, and its dependencies do not name ${dependency.options.name}. The game loads mods in the order of their names unless one says which it comes after: write dependencies: [${JSON.stringify(dependency.options.name)}] in defineMod, or what it defines may be read after what uses it.`,
        definition: "dependencies",
        path: "",
      });
    }
  }

  // A replacement is a string the game reads like any other, only last. A
  // string a dependency ships is there as well.
  for (const set of [
    ...dependencies.flatMap((dependency) => [dependency.localisation, dependency.localisationReplacements]),
    mod.localisation,
    mod.localisationReplacements,
  ]) {
    for (const [language, entries] of set) {
      const bucket: Set<string> = strings.get(language) ?? new Set<string>();
      for (const entry of entries) {
        bucket.add(entry.key);
      }
      strings.set(language, bucket);
    }
  }

  const localised = (language: string, key: string): boolean =>
    strings.get(language)?.has(key) === true || vanillaLocalisation().has(key);

  // A mod's own definitions generate modifiers exactly as vanilla's do: adding a
  // job called `my_job` brings `job_my_job_add` into existence, so the mod has to
  // be part of what the namespace is expanded over. What its raw files define
  // is its own as well.
  const parsedFiles: ReadonlyMap<string, Document> = parseRawFiles(mod.files);
  // What the raw files define is checked as what `define()` builds is: a file
  // written by hand is read by the game like any other.
  const definitions: readonly DefinitionRecord[] = [
    ...mod.definitions,
    ...rawDefinitions(model, mod.files, parsedFiles),
  ];
  // What the mods this one builds on define: known, and not checked.
  const dependencyFiles: ReadonlyMap<string, Document> = parseRawFiles(
    dependencies.flatMap((dependency) => dependency.files),
  );
  const dependencyDefinitions: readonly DefinitionRecord[] = dependencies.flatMap((dependency) => [
    ...dependency.definitions,
    ...rawDefinitions(model, dependency.files, dependencyFiles),
  ]);
  const ownIds: Record<string, string[]> = rawFileIds(model, parsedFiles);
  for (const [type, ids] of Object.entries(rawFileIds(model, dependencyFiles))) {
    (ownIds[type] ??= []).push(...ids);
  }
  for (const definition of [...dependencies.flatMap((dependency) => dependency.definitions), ...mod.definitions]) {
    (ownIds[definition.type] ??= []).push(definition.id);
  }
  const idsByType: Readonly<Record<string, readonly string[]>> = mergeIdsByType(vanillaIdsByType, ownIds);
  // An extracted enum is read off the game once; a mod that defines an event
  // chain brings its counters into existence the same way it brings modifiers.
  const ownEnumMembers: Readonly<Record<string, readonly string[]>> = withOwnEnumMembers(
    model,
    [...dependencies.flatMap((dependency) => dependency.definitions), ...mod.definitions],
    new Map([...dependencyFiles, ...parsedFiles]),
  );
  const fileExists: (path: string) => boolean = fileLookup([mod, ...dependencies]);
  const idSets = new Map<string, ReadonlySet<string>>();
  const known = (type: string): ReadonlySet<string> | undefined => {
    const ids: readonly string[] | undefined = idsByType[type];
    if (ids === undefined) {
      return undefined;
    }
    let set: ReadonlySet<string> | undefined = idSets.get(type);
    if (set === undefined) {
      set = new Set(ids);
      idSets.set(type, set);
    }
    return set;
  };
  const loadContext: LoadCheckContext = {
    defines: (type: string, id: string): boolean => known(type)?.has(id) === true,
    ids: (type: string): readonly string[] => idsByType[type] ?? [],
    command: (family: "effect" | "trigger", name: string): boolean =>
      engineCommandNames(model, family).has(name.toLowerCase()),
    // The modifiers the game defines itself, without the names read off the
    // keys of its strings: expanded only when a static modifier asks.
    modifier: (name: string): boolean => {
      engineModifiers ??= expandModifierNames(model.modifiers, idsByType);
      return engineModifiers.has(name.toLowerCase());
    },
    fileExists,
    // A category the mod defines is the mod's: the game keeps the last
    // economic category of an id it reads.
    budgetUse: (category: string): CategoryBudgetUse | undefined => {
      if (ownBudgetUse.has(category)) {
        return ownBudgetUse.get(category);
      }
      return known("economic_category")?.has(category) === true
        ? {
            budget: vanillaAiBudgetCategories.includes(category),
            parentExpenditure: Object.hasOwn(vanillaAiParentExpenditure, category)
              ? (vanillaAiParentExpenditure[category] ?? [])
              : [],
            parentUpkeep: Object.hasOwn(vanillaAiParentUpkeep, category) ? (vanillaAiParentUpkeep[category] ?? []) : [],
          }
        : undefined;
    },
    policyOptions: (policy: string): readonly string[] | undefined =>
      ownPolicyOptions.has(policy)
        ? ownPolicyOptions.get(policy)
        : Object.hasOwn(vanillaPolicyOptions, policy)
          ? vanillaPolicyOptions[policy]
          : undefined,
    // A mesh the mod defines is the mod's, whatever the base game calls its
    // own; one of the base game's that is not listed declares no animation.
    meshAnimations: (mesh: string): readonly string[] | undefined => {
      const own: ReadonlySet<string> | null | undefined = meshAnimations.get(mesh);
      if (own !== undefined) {
        return own === null ? undefined : [...own];
      }
      // Its own entries only: a mesh may be called `constructor`, and the
      // list is a plain object.
      if (Object.hasOwn(vanillaMeshAnimations, mesh)) {
        return vanillaMeshAnimations[mesh];
      }
      return known("model_mesh")?.has(mesh) === true ? [] : undefined;
    },
    guiElement: (name: string): GuiElement | undefined => guiElements.get(name.toLowerCase()),
  };
  // The elements the interface keeps by name, as its table folds a name: the
  // base game's, and the mod's own over them, since the last element read of
  // a name is the one the name finds and which file is read last is the mod's
  // to choose. Not the base game's where the mod hides the directory.
  const guiElements = new Map<string, GuiElement>();
  /** The names of the mod's own elements already seen, lower-cased. */
  const replacedElements = new Set<string>();
  if (!hiddenDirectories.has("interface")) {
    const horizontal: ReadonlySet<string> = new Set(vanillaHorizontalScrollbars);
    for (const [kind, names] of Object.entries(vanillaGuiElements)) {
      for (const name of names) {
        guiElements.set(name.toLowerCase(), { name, kind, horizontal: horizontal.has(name) });
      }
    }
  }
  for (const definition of dependencyDefinitions) {
    if (definition.type === "gui_type") {
      for (const element of guiElementsOf(loadBlockOf(definition.body))) {
        guiElements.set(element.name.toLowerCase(), element);
      }
    }
  }
  for (const definition of definitions) {
    if (definition.type !== "gui_type") {
      continue;
    }
    for (const element of guiElementsOf(loadBlockOf(definition.body))) {
      const taken: GuiElement | undefined = guiElements.get(element.name.toLowerCase());
      // One of the base game's, or of a mod this one builds on: an element of
      // the mod's own declared twice is the mod's to arrange.
      if (taken !== undefined && !replacedElements.has(element.name.toLowerCase())) {
        diagnostics.push({
          severity: "warning",
          code: "replaces-vanilla-definition",
          message: `${element.name} is the name of an element of the interface that is already declared, as a ${taken.kind}. The interface keeps one element under a name, whatever kind it is and however the name is cased, and the last one read takes the place: this one is built wherever the game builds ${taken.name}, if its file is read after the other's. Files are read in the order of their names; choose another name unless replacing is meant.`,
          definition: definition.id,
          path: element.kind,
        });
      }
      replacedElements.add(element.name.toLowerCase());
    }
  }
  for (const definition of definitions) {
    if (definition.type === "gui_type") {
      for (const element of guiElementsOf(loadBlockOf(definition.body))) {
        guiElements.set(element.name.toLowerCase(), element);
      }
    }
  }
  const meshAnimations: ReadonlyMap<string, ReadonlySet<string> | null> = ownMeshAnimations(
    [...dependencies.flatMap((dependency) => dependency.definitions), ...mod.definitions],
    new Map([...dependencyFiles, ...parsedFiles]),
  );
  // `undefined` for a category that holds script this cannot read through and
  // does not itself say yes: an `inline_script` may say it, so nothing is known.
  const ownBudgetUse = new Map<string, CategoryBudgetUse | undefined>();
  for (const definition of [...dependencyDefinitions, ...definitions]) {
    if (definition.type === "economic_category") {
      const category: LoadBlock = loadBlockOf(definition.body);
      const use: CategoryBudgetUse = categoryBudgetUse(category);
      ownBudgetUse.set(definition.id, category.open && !use.budget ? undefined : use);
    }
  }
  // `undefined` for a policy that holds script this cannot read through: an
  // `inline_script` may add options, so the list would be a part of one.
  const ownPolicyOptions = new Map<string, readonly string[] | undefined>();
  for (const definition of [...dependencyDefinitions, ...definitions]) {
    if (definition.type === "policy") {
      const policy: LoadBlock = loadBlockOf(definition.body);
      const before: readonly string[] | undefined = ownPolicyOptions.has(definition.id)
        ? ownPolicyOptions.get(definition.id)
        : [];
      ownPolicyOptions.set(
        definition.id,
        policy.open || before === undefined ? undefined : [...before, ...policyOptionsOf(policy)],
      );
    }
  }
  /** The keys every definition of an id writes between them, by `type:id`, lower-cased. */
  const overlaidKeys = new Map<string, Set<string>>();
  /** What the mods this one builds on define, as `type:id`: read before anything of this mod's. */
  const dependencyIdentities: ReadonlySet<string> = new Set(
    dependencyDefinitions.map((definition) => `${definition.type}:${definition.id}`),
  );
  for (const definition of [...dependencyDefinitions, ...definitions]) {
    const identity: string = `${definition.type}:${definition.id}`;
    const keys: Set<string> = overlaidKeys.get(identity) ?? new Set<string>();
    for (const [key] of entriesOf(definition.body).keyed) {
      keys.add(key.toLowerCase());
    }
    overlaidKeys.set(identity, keys);
  }
  /** The subplans this mod's earlier definitions of each economic plan hold, by plan. */
  const ownSubplans = new Map<string, Set<string>>();
  /** Every definition as the load checks read it, for what is asked of them together. */
  const scriptedDefinitions: ScriptedDefinition[] = [];
  let engineModifiers: ReadonlySet<string> | undefined;
  const modifiers: ReadonlySet<string> = expandModifierNames(model.modifiers, idsByType, vanillaModifierNames);

  const walker: Walker = {
    resolver: new SchemaResolver(model, {
      idsByType,
      modifierNames: modifiers,
      enumMembers: ownEnumMembers,
      scriptedParameters: vanillaScriptedParameters,
    }),
    model,
    modifiers,
    idsByType,
    known,
    enumMembers: ownEnumMembers,
    macroKeys: new Set(model.policy.macros.map((macro) => macro.key.toLowerCase())),
    fileExists,
    isTrigger: (name: string): boolean =>
      engineCommandNames(model, "trigger").has(name.toLowerCase()) || known("scripted_trigger")?.has(name) === true,
    localised,
    languages,
    type: "",
    inVariant: () => false,
    noScope: undefined,
    scripted: new Map(
      [...dependencyDefinitions, ...definitions]
        .filter((definition) => definition.type === "scripted_effect" || definition.type === "scripted_trigger")
        .map((definition) => [`${definition.type.replace(/^scripted_/u, "")}:${definition.id}`, definition]),
    ),
    calls: [],
    caller: undefined,
    followed: new Map<string, readonly ValidationDiagnostic[]>(),
    unlocalised: new Set<string>(),
    diagnostics,
  };

  // The events fired with no scope at all: the ones only the on_actions the
  // game fires that way list, and that nothing else names.
  const mentioned: ReadonlyMap<string, number> = mentions(mod.definitions, mod.files);
  const firedWithoutScope: ReadonlyMap<string, readonly string[]> = scopelessEvents(
    onActionListings(mod.definitions),
    mentioned,
  );

  for (const definition of definitions) {
    const type: DefinitionType | undefined = model.definitionTypes.find(
      (candidate) => candidate.id === definition.type,
    );

    if (type === undefined) {
      diagnostics.push({
        severity: "error",
        code: "unknown-definition-type",
        message: `${definition.type} is not a definition type in the schema.`,
        definition: definition.id,
        path: "",
      });
      continue;
    }

    // Two definitions of the same id, of which the game keeps one. Unless it
    // merges them — a mod may well add to `on_game_start` from two places, and
    // every one of them runs.
    const identity: string = `${definition.type}:${definition.id}`;
    const precedence: DefinitionPrecedence = precedenceOf(type);

    if (seen.has(identity) && precedence !== "merged" && precedence !== "overlaid") {
      diagnostics.push({
        severity: "error",
        code: "duplicate-definition",
        message: duplicateMessage(definition, precedence),
        definition: definition.id,
        path: "",
      });
    }
    // Defining an id the base game already uses replaces its definition
    // wholesale where the game keeps the last one it reads, and does nothing
    // at all where it keeps the first and reads the base game's first.
    // Sometimes replacing is the point; it is never something to discover
    // afterwards. Except where the game merges instead — adding to
    // `on_game_start` is how a mod hooks the start of a game, and every mod
    // that does it correctly was being warned about it.
    // A directory named in `replace_path` is one the game reads no base-game
    // file from, so nothing of the base game's is left there to replace or to
    // be read first; `emit` says what hiding the directory costs.
    const definesVanillaId: boolean =
      !hiddenDirectories.has(definition.directory) && (vanillaIdsByType[definition.type] ?? []).includes(definition.id);
    // Read into a definition that is already there: what this one leaves out
    // the other has, so nothing is missing from it.
    const readIntoAnother: boolean =
      precedence === "overlaid" && (definesVanillaId || seen.has(identity) || dependencyIdentities.has(identity));

    if (precedence === "overlaid") {
      if (definesVanillaId) {
        diagnostics.push(...vanillaOverlay(mod, definition, replacedFiles));
      }
      if (definition.type === "economic_plan") {
        diagnostics.push(...subplansReadTwice(definition, ownSubplans));
      }
    } else if (precedence !== "merged" && definesVanillaId) {
      diagnostics.push(vanillaOverride(mod, definition, precedence, replacedFiles));
    }

    // An event id is `namespace.number`, and the file declares the namespace.
    // All 9,995 of vanilla's are; one without a namespace resolves to nothing.
    if (type.source.directory === "events" && !definition.id.includes(".")) {
      diagnostics.push({
        severity: "error",
        code: "unnamespaced-event",
        message: `${definition.id} needs a namespace: an event id is written \`namespace.number\`, and the file declares that namespace.`,
        definition: definition.id,
        path: "",
      });
    }

    // A country event and a planet event are the same type read on different
    // objects, and the variant is what says which.
    const variantScope = type.variants.find(
      (candidate) => candidate.id === definition.variant && typeof candidate.entryScope === "string",
    )?.entryScope;
    const scopeName: string | undefined =
      typeof variantScope === "string"
        ? variantScope
        : typeof type.entryScope === "string"
          ? type.entryScope
          : undefined;
    const firedScopeless: readonly string[] | undefined =
      definition.type === "event" ? firedWithoutScope.get(definition.id) : undefined;
    const firedBy: readonly string[] | undefined = definition.blockKey === "event" ? firedScopeless : undefined;
    // An event of some kind of object that nothing hands one.
    const unfired: string | undefined =
      firedScopeless === undefined || definition.blockKey === undefined
        ? undefined
        : scopelessTypedEvent(
            definition.id,
            definition.blockKey,
            firedScopeless,
            (name: string): boolean => known("on_action")?.has(name) === true,
          );
    if (unfired !== undefined) {
      diagnostics.push({
        severity: "error",
        code: "scopeless-event",
        message: unfired,
        definition: definition.id,
        path: "",
      });
    }
    walker.noScope =
      firedBy === undefined
        ? undefined
        : `${definition.id} is fired only by ${firedBy.join(" and ")}, which ${firedBy.length === 1 ? "fires" : "fire"} it with none`;
    const entryScope: ScopeState =
      firedBy !== undefined
        ? { current: NO_SCOPE, root: NO_SCOPE, prev: NO_SCOPE, from: NO_SCOPE }
        : scopeName === undefined
          ? {}
          : { current: scopeName, root: scopeName };

    const root: BlockRules = walker.resolver.rulesForType(type);
    const subject: VariantSubject = variantSubject(definition);
    walker.type = type.id;
    walker.caller =
      definition.type === "scripted_effect"
        ? `effect:${definition.id}`
        : definition.type === "scripted_trigger"
          ? `trigger:${definition.id}`
          : undefined;
    walker.followed.clear();
    walker.inVariant = (variant: string): boolean => {
      const found = type.variants.find((candidate) => candidate.id === variant);
      return found !== undefined && variantHolds(found.when, subject);
    };
    walkBlock(walker, definition.id, "", root, definition.body, entryScope, comparesIn(root, false), root);

    // A field the game needs and the definition does not have. What counts as
    // needed is checked against vanilla itself — a requirement base-game content
    // violates is not one — so this fires only on a field every definition of
    // the type carries.
    const present = new Set<string>(entriesOf(definition.body).keyed.map(([key]) => key.toLowerCase()));

    // A tagged type carries its identity in a field the body does not hold:
    // `define` writes it, so the definition has it.
    if (definition.nameField !== undefined) {
      present.add(definition.nameField.toLowerCase());
    }

    // Where the game reads every definition of an id into one, a field is
    // there when any of them writes it, whichever comes first.
    for (const other of precedence === "overlaid" ? (overlaidKeys.get(identity) ?? []) : []) {
      present.add(other);
    }

    for (const key of readIntoAnother ? [] : requiredKeys(type)) {
      if (!present.has(key.toLowerCase())) {
        diagnostics.push({
          severity: "error",
          code: "missing-field",
          message: `${definition.type} needs ${key}, and this definition has none.`,
          definition: definition.id,
          path: "",
        });
      }
    }

    // What the game's loader logs about this definition. Asked of every
    // definition: any of them may queue fleet actions.
    const loaded: LoadBlock = loadBlockOf(definition.body);
    scriptedDefinitions.push({ id: definition.id, type: definition.type, body: loaded });

    for (const finding of loadChecks(
      definition.type,
      definition.id,
      loaded,
      loadContext,
      definition.blockKey ?? definition.id,
      definitionFilePath(mod.options, definition),
    )) {
      diagnostics.push({
        severity: finding.severity ?? "warning",
        code: finding.code,
        message: finding.message,
        definition: definition.id,
        path: finding.path,
      });
    }

    seen.add(identity);

    // A missing string shows in-game as the raw key: easy to ship, easy to miss.
    for (const requirement of type.localisation) {
      if (
        !requirement.required ||
        requirement.source.kind !== "definition-id" ||
        !requirementApplies(type, requirement, subject)
      ) {
        continue;
      }

      const key: string = localisationKey(requirement.source.pattern, definition.id);

      for (const language of languages) {
        if (!localised(language, key) && firstMention(walker.unlocalised, definition.id, language, key)) {
          diagnostics.push({
            severity: "warning",
            code: "missing-localisation",
            message: `No ${language} string for ${key}; the game will show the key itself.`,
            definition: definition.id,
            path: "",
          });
        }
      }
    }
  }

  // An id two blocks register, counting each copy the game builds of a
  // scripted effect that holds one.
  // What a mod this one builds on registers counts with it: an id it uses is
  // taken, and a scripted effect of its own is built once more for each call
  // this mod makes of it.
  const borrowed: readonly ScriptedDefinition[] = dependencyDefinitions.map((definition) => ({
    id: definition.id,
    type: definition.type,
    body: loadBlockOf(definition.body),
    borrowed: true,
  }));
  for (const finding of scriptIdFindings([...scriptedDefinitions, ...borrowed], walker.calls ?? [], vanillaScriptIds)) {
    diagnostics.push({ severity: "error", code: "duplicate-script-id", ...finding });
  }

  // A plan one of those mods defines is read before this mod's definition of
  // it, which is read into it: its income is the plan's.
  const ownPlans: ReadonlySet<string> = new Set(
    definitions.filter((definition) => definition.type === "economic_plan").map((definition) => definition.id),
  );
  diagnostics.push(
    ...plansWithoutIncome([...dependencyDefinitions, ...definitions], hiddenDirectories).filter((diagnostic) =>
      ownPlans.has(diagnostic.definition),
    ),
  );
  diagnostics.push(...scriptedVariables(mod, parsedFiles, mentioned, hiddenDirectories));

  return diagnostics.sort(
    (left, right) =>
      compareOrdinal(left.definition, right.definition) ||
      compareOrdinal(left.path, right.path) ||
      compareOrdinal(left.code, right.code) ||
      compareOrdinal(left.message, right.message),
  );
}

export type { ValueRule };
