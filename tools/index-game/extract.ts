import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  NodeKind,
  optionalBlockParameter,
  parse,
  type Block,
  type Document,
  type EntryNode,
} from "../../src/syntax/index.js";
import { definitionIds } from "../../src/schema/definition-ids.js";
import { captureFromDocument } from "../../src/schema/extraction.js";
import { loadBlockOfEntries, type LoadBlock } from "../../src/schema/load-checks.js";
import {
  categoryBudgetUse,
  fleetActionFacts,
  guiElementsOf,
  policyOptionsOf,
  subplansOf,
  type CategoryBudgetUse,
  type GuiElement,
} from "../../src/schema/load-facts.js";
import { meshAnimationsOf } from "../../src/schema/mesh-animations.js";
import { gameDeclaredFieldTypes } from "../../src/schema/open-fields.js";
import { expandInlineScripts, readsToTheEnd, type InlineScriptLoader } from "./inline-scripts.js";
import type { DefinitionType, EnumDefinition, SchemaModel } from "../../src/schema/ir.js";

/**
 * Indexes the installed game.
 *
 * Two things only exist once the game is on disk: the identifiers vanilla
 * defines, and the members of an enum whose values are extracted from script
 * rather than listed in the schema. Both are needed before a reference to
 * either can be checked or offered as a type.
 *
 * Only names are collected. Localisation text, numeric balance and script
 * bodies stay where they are: names are what a mod must write to refer to base
 * game content, and nothing else may be redistributed.
 */

const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(["", ".txt", ".gui", ".gfx", ".asset", ".sound"]);

/**
 * Directories the game reads files from that are not script.
 *
 * A mod's `.dds` at a vanilla path replaces the vanilla one — that is how a
 * retexture works — and the filename collision check cannot say so without
 * these names. They are not reachable from the definition types, whose
 * directories are where script lives, so the collision check was structurally
 * unable to fire for the formats an asset is actually in.
 */
const ASSET_DIRECTORIES: readonly string[] = ["flags", "fonts", "gfx", "interface", "localisation", "music", "sound"];
const READ_CONCURRENCY = 32;

export interface TypeIndex {
  readonly type: string;
  readonly directory: string;
  readonly ids: readonly string[];
  /** For a tagged type, the block keys vanilla writes its definitions under. */
  readonly tags: readonly string[];
  /**
   * How many of vanilla's definitions of this type sit in a file of each
   * extension.
   *
   * The game lists `interface` for `.gfx` and `.gui` and `sound` for `.asset`,
   * and a definition in a file of any other extension there is never opened.
   * Which of the files in a directory a type lives in is a fact about the type,
   * not the directory: `gfx/models` holds meshes in `.gfx` and entities in
   * `.asset`.
   */
  readonly extensions: Readonly<Record<string, number>>;
  /**
   * For a type read from inside a block, how many of its definitions sit under
   * each block key: `spriteTypes` for every sprite, a different civic for each
   * `swap_type`.
   */
  readonly containers: Readonly<Record<string, number>>;
}

/** The scripted trigger and effect types whose calls take parameters. */
const CALLABLE_TYPES: readonly string[] = ["scripted_trigger", "scripted_effect"];

export interface EnumIndex {
  readonly id: string;
  readonly members: readonly string[];
}

export interface GameIndex {
  readonly version: string;
  /** What the launcher compares a mod's `supported_version` against. */
  readonly modsCompatibilityVersion: string;
  /** The languages the game ships, from its own `localisation/languages.yml`. */
  readonly languages: readonly string[];
  readonly types: readonly TypeIndex[];
  readonly enums: readonly EnumIndex[];
  readonly filesRead: number;
  /**
   * Every file vanilla ships, by directory.
   *
   * Stellaris replaces a vanilla file outright when a mod ships one of the same
   * name, silently disabling everything else that file defined. Emitting a mod
   * cannot warn about that without knowing these names.
   */
  readonly vanillaFiles: Readonly<Record<string, readonly string[]>>;
  /**
   * Modifier names the game localises.
   *
   * Every modifier the executable carries has a `mod_<name>` string, so the keys
   * of those strings name modifiers that no rule generates and that a dump older
   * than this build has not heard of. Keys only — the strings themselves stay
   * where they are.
   */
  readonly modifierNames: readonly string[];
  /**
   * Every localisation key the base game defines, in any language.
   *
   * A definition names strings by key — an event's `desc`, an option's `name`,
   * a `custom_tooltip` — and a key nothing defines shows in game as the key
   * itself. A mod may name the base game's strings as well as its own, so the
   * check needs to know which keys are the game's. Keys only, never the text;
   * compared as written, because the game looks a key up by the hash of its
   * bytes and folds no case.
   */
  readonly localisationKeys: readonly string[];
  /**
   * Field names the game declares, for the types that declare their own.
   *
   * `common/defines` holds a few thousand engine constants that no ported corpus
   * can stay ahead of. What the game ships is the whole valid set.
   */
  readonly fieldNames: Readonly<Record<string, readonly string[]>>;
  /**
   * The `$NAME$` substitutions each scripted trigger or effect declares, keyed
   * `<type>:<id>`.
   *
   * A call passes them by name — `no_resource_for_component = { RESOURCE = x }`
   * — and a name the callee never mentions is substituted nowhere, so the call
   * silently does something other than what was written. The set is knowable
   * only from the callee's body, which is why it is indexed rather than listed.
   */
  readonly scriptedParameters: Readonly<Record<string, readonly string[]>>;
  /**
   * The animation ids each animated mesh declares: the `id` of every
   * `animation = { id = … type = … }` in its `pdxmesh` block.
   *
   * A state of an entity plays one of its mesh's ids, not an animation by
   * name, and the game logs a state that names anything else. Which ids a
   * mesh has is only in the mesh, so they are indexed with it. A mesh with
   * none is left out.
   */
  readonly meshAnimations: Readonly<Record<string, readonly string[]>>;
  /**
   * The `set_name` of each subplan the base game writes, by economic plan,
   * through the inline scripts a plan is assembled from.
   *
   * The game reads a second definition of a plan into the first, and a subplan
   * replaces the one of the same name, so whether a mod's subplan adds to a
   * plan or takes one of these out is decided by its name.
   */
  readonly economicPlanSubplans: Readonly<Record<string, readonly string[]>>;
  /** What each economic category says to the AI's budget; only the ones that say anything. */
  readonly categoryBudgetUse: Readonly<Record<string, CategoryBudgetUse>>;
  /** The options each policy holds, by name. */
  readonly policyOptions: Readonly<Record<string, readonly string[]>>;
  /**
   * The elements the interface keeps by name, by the word each is declared
   * with in a `guiTypes` block, lower-cased: the last one read of a name,
   * which is the one the name finds.
   */
  readonly guiElements: Readonly<Record<string, readonly string[]>>;
  /** The `extendedScrollbarType`s that say `horizontal = yes`. */
  readonly horizontalScrollbars: readonly string[];
  /** The `@name`s `common/scripted_variables` declares for every file of the game. */
  readonly scriptedVariables: readonly string[];
  /** The `id`s the triggers and effects of the base game's fleet actions register. */
  readonly scriptIds: { readonly trigger: readonly string[]; readonly effect: readonly string[] };
}

/**
 * Every `$NAME$` a block mentions, at any depth.
 *
 * The marker appears in three places and all three count: as a whole key or
 * value, inside a longer name (`remove_$SCOPE$_flag`), and with a default
 * (`$AMOUNT|1$`). Only the name before the bar is the parameter.
 */
const PARAMETER_PATTERN = /\$([A-Za-z_][A-Za-z0-9_]*)(?:\|[^$]*)?\$/gu;

function collectParametersFrom(text: string, into: Set<string>): void {
  for (const match of text.matchAll(PARAMETER_PATTERN)) {
    const name: string | undefined = match[1];
    if (name !== undefined) {
      into.add(name);
    }
  }
}

function collectParameters(entries: readonly EntryNode[], into: Set<string>): void {
  for (const entry of entries) {
    switch (entry.kind) {
      case NodeKind.Assignment:
        collectParametersFrom(entry.key.raw, into);

        if (entry.value.kind === NodeKind.Scalar) {
          collectParametersFrom(entry.value.raw, into);
        } else if (entry.value.kind === NodeKind.Block) {
          collectParameters(entry.value.entries, into);
        } else if (entry.value.kind === NodeKind.PrefixedBlock) {
          collectParametersFrom(entry.value.prefix.raw, into);
          collectParameters(entry.value.block.entries, into);
        } else if (entry.value.kind === NodeKind.InlineMath) {
          for (const token of entry.value.tokens) {
            collectParametersFrom(token.text, into);
          }
        }
        continue;
      case NodeKind.Scalar:
        collectParametersFrom(entry.raw, into);
        continue;
      case NodeKind.Block:
        collectParameters(entry.entries, into);
        continue;
      case NodeKind.OptionalBlock:
        // `[[POP_GROUP] ... ]` includes its body only when that parameter was
        // passed. The header names the parameter and the body uses it; both are
        // part of what the callee takes, and missing the header is what left 93
        // calls looking like they passed an unknown name. The header is read the
        // way the parser reads it: `[[SPECIES]` is one token, brackets and all,
        // so taking each token as a name found none and 30 vanilla calls came
        // out as passing a parameter the callee did not have.
        collectParametersFrom(`$${optionalBlockParameter(entry.header)}$`, into);
        collectParameters(entry.entries, into);
        continue;
      case NodeKind.PrefixedBlock:
        collectParametersFrom(entry.prefix.raw, into);
        collectParameters(entry.block.entries, into);
        continue;
      case NodeKind.InlineMath:
        for (const token of entry.tokens) {
          collectParametersFrom(token.text, into);
        }
        continue;
      default:
        continue;
    }
  }
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function mapWithLimit<Item, Result>(
  items: readonly Item[],
  limit: number,
  handler: (item: Item) => Promise<Result>,
): Promise<Result[]> {
  const results: Result[] = new Array<Result>(items.length);
  let next = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index: number = next;
      next += 1;
      const item: Item | undefined = items[index];

      if (item === undefined) {
        return;
      }

      // oxlint-disable-next-line no-await-in-loop
      results[index] = await handler(item);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function collectFiles(
  directory: string,
  recurse: boolean,
  // `null` rather than `undefined`: passing `undefined` to a parameter with a
  // default is the default, so the asset pass silently filtered to script.
  extensions: ReadonlySet<string> | null = SCRIPT_EXTENSIONS,
): Promise<string[]> {
  let entries: readonly Dirent[];

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const groups: string[][] = await Promise.all(
    entries.map(async (entry): Promise<string[]> => {
      const path: string = join(directory, entry.name);

      if (entry.isDirectory()) {
        return recurse ? collectFiles(path, recurse, extensions) : [];
      }

      if (!entry.isFile()) {
        return [];
      }

      if (extensions === null) {
        return [path];
      }

      const dot: number = entry.name.lastIndexOf(".");
      const extension: string = dot < 0 ? "" : entry.name.slice(dot).toLowerCase();
      return extensions.has(extension) ? [path] : [];
    }),
  );

  return groups.flat();
}

function blockOf(entry: EntryNode): Block | undefined {
  return entry.kind === NodeKind.Assignment && entry.value.kind === NodeKind.Block ? entry.value : undefined;
}

function keyOf(entry: EntryNode): string | undefined {
  return entry.kind === NodeKind.Assignment ? String(entry.key.value) : undefined;
}

/**
 * The block keys a tagged type is written under.
 *
 * `taggedBlocks` means the block key is a tag and the identity is a field
 * inside: an event is `country_event = { id = utopia.1 }`, never
 * `utopia.1 = { ... }`. cwt leaves the tag list empty, so the tags are read off
 * the game — without them a mod cannot write one of these 44 types at all.
 */
function definitionTags(type: DefinitionType, document: Document, into: Set<string>): void {
  if (type.source.kind !== "tagged-blocks") {
    return;
  }

  const filter = type.source.rootKeyFilter;
  const named: readonly string[] = (filter?.values ?? []).map((value) => value.toLowerCase());
  const accepted = (key: string): boolean =>
    filter === undefined
      ? true
      : filter.mode === "include"
        ? named.includes(key.toLowerCase())
        : !named.includes(key.toLowerCase());

  const nameField: string = type.source.nameField;
  const container = type.source.container;

  const claim = (key: string, body: Block): void => {
    // Only a block that carries the name field is a definition of this type;
    // the settings blocks beside them are not.
    // The game reads a key without regard to case, and vanilla writes a
    // special project's `KEY` both ways.
    if (body.entries.some((field) => keyOf(field)?.toLowerCase() === nameField.toLowerCase())) {
      into.add(key.replace(/^"|"$/gu, ""));
    }
  };

  for (const entry of document.entries) {
    const key: string | undefined = keyOf(entry);
    const block: Block | undefined = blockOf(entry);

    if (key === undefined || block === undefined) {
      continue;
    }

    if (container !== undefined) {
      if (container.kind !== "any-container" && container.key.toLowerCase() !== key.toLowerCase()) {
        continue;
      }
      for (const nested of block.entries) {
        const nestedKey: string | undefined = keyOf(nested);
        const nestedBlock: Block | undefined = blockOf(nested);
        if (nestedKey !== undefined && nestedBlock !== undefined && accepted(nestedKey)) {
          claim(nestedKey, nestedBlock);
        }
      }
      continue;
    }

    if (accepted(key)) {
      claim(key, block);
    }
  }
}

/** `.gfx` for `spriteTypes.gfx`, the empty string for an extensionless inline script. */
function extensionOf(fileName: string): string {
  const dot: number = fileName.lastIndexOf(".");
  return dot < 0 ? "" : fileName.slice(dot).toLowerCase();
}

/**
 * The top-level keys of every block a definition type claims from one file.
 *
 * Where {@link definitionIds} reads what the definitions are called, this reads
 * what they contain — which for a defines block is the whole point, since the
 * engine constants are the fields.
 */
function definitionFieldKeys(type: DefinitionType, document: Document, into: Set<string>): void {
  const filter = type.source.rootKeyFilter;
  const named: readonly string[] = (filter?.values ?? []).map((value) => value.toLowerCase());
  const accepted = (key: string): boolean =>
    filter === undefined
      ? true
      : filter.mode === "include"
        ? named.includes(key.toLowerCase())
        : !named.includes(key.toLowerCase());

  const claim = (body: Block): void => {
    for (const entry of body.entries) {
      const key: string | undefined = keyOf(entry);
      if (key !== undefined) {
        into.add(key);
      }
    }
  };

  if (type.source.kind === "file-definitions") {
    claim({ kind: NodeKind.Block, entries: document.entries, closed: true, span: document.span });
    return;
  }

  const container = type.source.container;

  for (const entry of document.entries) {
    const key: string | undefined = keyOf(entry);
    const block: Block | undefined = blockOf(entry);

    if (key === undefined || block === undefined) {
      continue;
    }

    if (container === undefined) {
      if (accepted(key)) {
        claim(block);
      }
      continue;
    }

    if (container.kind === "any-container" || container.key.toLowerCase() === key.toLowerCase()) {
      for (const nested of block.entries) {
        const nestedKey: string | undefined = keyOf(nested);
        const nestedBlock: Block | undefined = blockOf(nested);
        if (nestedKey !== undefined && nestedBlock !== undefined && accepted(nestedKey)) {
          claim(nestedBlock);
        }
      }
    }
  }
}

export async function indexGame(model: SchemaModel, gamePath: string, version: string): Promise<GameIndex> {
  let filesRead = 0;

  // The script files an `inline_script` names, read once each: 628 of them,
  // named from 6,917 places.
  const inlineScripts = new Map<string, string | undefined>();
  const inlineScriptTexts = new Map<string, string>();
  const inlineScriptRoot: string = join(gamePath, "common", "inline_scripts");
  await mapWithLimit(await collectFiles(inlineScriptRoot, true), READ_CONCURRENCY, async (file): Promise<void> => {
    const name: string = file
      .slice(inlineScriptRoot.length + 1)
      .replaceAll("\\", "/")
      .replace(/\.txt$/iu, "");
    inlineScriptTexts.set(
      name.toLowerCase(),
      new TextDecoder("utf-8", { ignoreBOM: true }).decode(await readFile(file)),
    );
  });
  const loadInlineScript: InlineScriptLoader = (name: string): string | undefined => {
    const key: string = name
      .replaceAll("\\", "/")
      .replace(/\.txt$/iu, "")
      .toLowerCase();
    if (!inlineScripts.has(key)) {
      inlineScripts.set(key, inlineScriptTexts.get(key));
    }
    return inlineScripts.get(key);
  };

  /**
   * Streams one directory's documents past a visitor.
   *
   * Holding every parsed document at once exhausts the heap — 2,200 files with
   * full trivia and source positions is orders of magnitude more than the
   * identifiers being collected from them. Each document is released as soon as
   * it has been visited.
   */
  const forEachDocument = async (
    directory: string,
    recurse: boolean,
    visit: (fileName: string, document: Document) => void,
    only?: readonly string[],
  ): Promise<void> => {
    const all: readonly string[] = await collectFiles(join(gamePath, ...directory.split("/")), recurse);
    // A type that names its files means those files. `alert` reads
    // `common/alerts.txt`, not every file under `common`.
    const files: readonly string[] =
      only === undefined ? all : all.filter((file) => only.includes(file.split(/[\\/]/u).at(-1) ?? ""));

    await mapWithLimit(files, READ_CONCURRENCY, async (file): Promise<void> => {
      const source: string = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await readFile(file));
      const result = parse(source);
      filesRead += 1;

      // A file the game reads to its end is read here too, with each
      // `inline_script` replaced by what it injects: the definitions those
      // write are definitions.
      if (!readsToTheEnd(result)) {
        return;
      }

      visit(file.split(/[\\/]/u).at(-1) ?? "", expandInlineScripts(result.document, loadInlineScript));
    });
  };

  const fieldNames: Record<string, string[]> = {};

  const types: TypeIndex[] = await mapWithLimit(model.definitionTypes, 2, async (type): Promise<TypeIndex> => {
    const ids = new Set<string>();
    const tags = new Set<string>();
    const extensions: Record<string, number> = {};
    const containers: Record<string, number> = {};
    const fields: Set<string> | undefined = gameDeclaredFieldTypes.includes(type.id) ? new Set<string>() : undefined;

    await forEachDocument(
      type.source.directory,
      type.source.includeSubdirectories,
      (fileName, document) => {
        const extension: string = extensionOf(fileName);

        for (const found of definitionIds(type, document, fileName)) {
          ids.add(found.id);
          extensions[extension] = (extensions[extension] ?? 0) + 1;

          if (found.container !== undefined) {
            containers[found.container] = (containers[found.container] ?? 0) + 1;
          }
        }

        definitionTags(type, document, tags);

        if (fields !== undefined) {
          definitionFieldKeys(type, document, fields);
        }
      },
      type.source.files,
    );

    if (fields !== undefined) {
      fieldNames[type.id] = [...fields].sort(compareOrdinal);
    }

    return {
      type: type.id,
      directory: type.source.directory,
      ids: [...ids].sort(compareOrdinal),
      tags: [...tags].sort(compareOrdinal),
      extensions,
      containers,
    };
  });

  const extracted: readonly EnumDefinition[] = model.enums.filter((definition) => definition.kind === "extracted-enum");

  const enums: EnumIndex[] = await mapWithLimit(extracted, 4, async (definition): Promise<EnumIndex> => {
    const members = new Set<string>();

    if (definition.kind === "extracted-enum") {
      await Promise.all(
        definition.sources.map(async (source) =>
          forEachDocument(source.directory, source.includeSubdirectories, (_fileName, document) => {
            captureFromDocument(document.entries, source.route, source.startFromRoot, members);
          }),
        ),
      );
    }

    return { id: definition.id, members: [...members].sort(compareOrdinal) };
  });

  const scriptedParameters: Record<string, readonly string[]> = {};

  await Promise.all(
    CALLABLE_TYPES.map(async (typeId): Promise<void> => {
      const type: DefinitionType | undefined = model.definitionTypes.find((candidate) => candidate.id === typeId);

      if (type === undefined) {
        return;
      }

      await forEachDocument(
        type.source.directory,
        type.source.includeSubdirectories,
        (_fileName, document) => {
          for (const entry of document.entries) {
            const body: Block | undefined = blockOf(entry);
            const id: string | undefined = keyOf(entry);

            if (body === undefined || id === undefined || id.startsWith("@")) {
              continue;
            }

            const names = new Set<string>();
            collectParameters(body.entries, names);
            scriptedParameters[`${typeId}:${id}`] = [...names].sort(compareOrdinal);
          }
        },
        type.source.files,
      );
    }),
  );

  const meshes = new Map<string, Set<string>>();
  await forEachDocument("gfx", true, (_fileName, document) => {
    meshAnimationsOf(document, meshes);
  });
  const meshAnimations: Record<string, readonly string[]> = {};
  for (const [name, ids] of [...meshes].sort(([left], [right]) => compareOrdinal(left, right))) {
    if (ids.size > 0) {
      meshAnimations[name] = [...ids].sort(compareOrdinal);
    }
  }

  // What one definition says that a check of another asks about. The files
  // are read as they come back, which is no order: each one's blocks are
  // kept with its name, and put together in the order of the names, as the
  // game reads a directory — the last category of an id is the one it keeps.
  const rootsInReadOrder = async (directory: string): Promise<readonly (readonly [string, LoadBlock])[]> => {
    const read: { readonly file: string; readonly blocks: readonly (readonly [string, LoadBlock])[] }[] = [];
    await forEachDocument(directory, true, (fileName, document) => {
      read.push({ file: fileName, blocks: rootBlocks(document) });
    });
    return read.sort((left, right) => compareOrdinal(left.file, right.file)).flatMap((entry) => entry.blocks);
  };

  const economicPlanSubplans: Record<string, string[]> = {};
  for (const [id, body] of await rootsInReadOrder("common/economic_plans")) {
    // A plan written in two files is one plan: the second is read into the first.
    const names: string[] = economicPlanSubplans[id] ?? [];
    names.push(...subplansOf(body).map((subplan) => subplan.name));
    economicPlanSubplans[id] = names;
  }

  const lastBudgetUse: Record<string, CategoryBudgetUse> = {};
  for (const [id, body] of await rootsInReadOrder("common/economic_categories")) {
    lastBudgetUse[id] = categoryBudgetUse(body);
  }
  // Only the ones that say anything, once the last definition of each is known.
  const budgetUse: Record<string, CategoryBudgetUse> = Object.fromEntries(
    Object.entries(lastBudgetUse).filter(
      ([, use]) => use.budget || use.parentExpenditure.length > 0 || use.parentUpkeep.length > 0,
    ),
  );

  const policyOptions: Record<string, readonly string[]> = {};
  for (const [id, body] of await rootsInReadOrder("common/policies")) {
    policyOptions[id] = policyOptionsOf(body);
  }

  // One table for the whole interface, which folds case and keeps the last
  // element put under a name.
  const guiByName = new Map<string, GuiElement>();
  for (const [key, body] of await rootsInReadOrder("interface")) {
    if (key.toLowerCase() === "guitypes") {
      for (const element of guiElementsOf(body)) {
        guiByName.set(element.name.toLowerCase(), element);
      }
    }
  }
  const guiElements: Record<string, string[]> = {};
  for (const element of [...guiByName.values()].sort((left, right) => compareOrdinal(left.name, right.name))) {
    (guiElements[element.kind] ??= []).push(element.name);
  }

  const scriptedVariables = new Set<string>();
  await forEachDocument("common/scripted_variables", true, (_fileName, document) => {
    for (const entry of document.entries) {
      const name: string | undefined = keyOf(entry);
      if (name?.startsWith("@") === true) {
        scriptedVariables.add(name);
      }
    }
  });

  const triggerIds = new Set<string>();
  const effectIds = new Set<string>();
  await Promise.all(
    ["common", "events"].map((directory) =>
      forEachDocument(directory, true, (_fileName, document) => {
        for (const [, body] of rootBlocks(document)) {
          for (const registered of fleetActionFacts(body).ids) {
            (registered.family === "trigger" ? triggerIds : effectIds).add(registered.id);
          }
        }
      }),
    ),
  );

  const vanillaFiles: Record<string, string[]> = {};

  // Every file of every directory the game reads script from, and of the ones
  // it reads assets from: a mod's file at a path the base game ships replaces
  // the base game's file whatever it holds. `weapon_components.csv` is every
  // weapon's damage and range and sits beside the `.txt` of
  // `common/component_templates`; listing script only, the one file of that
  // directory a mod could replace without a word was the table.
  const roots: readonly string[] = [
    ...new Set([
      ...model.definitionTypes.map((type) => type.source.directory.split("/")[0] ?? ""),
      ...ASSET_DIRECTORIES,
    ]),
  ]
    .filter((root) => root.length > 0)
    .sort(compareOrdinal);

  const assetListings: readonly (readonly string[])[] = await mapWithLimit(roots, 4, async (directory) =>
    collectFiles(join(gamePath, ...directory.split("/")), true, null),
  );

  for (const files of assetListings) {
    for (const file of files) {
      const relative: string = file.slice(gamePath.length + 1).replaceAll("\\", "/");
      const separator: number = relative.lastIndexOf("/");
      const directory: string = separator < 0 ? "" : relative.slice(0, separator);
      const name: string = relative.slice(separator + 1);
      const bucket: string[] = vanillaFiles[directory] ?? [];

      if (!bucket.includes(name)) {
        bucket.push(name);
      }
      vanillaFiles[directory] = bucket;
    }
  }

  for (const bucket of Object.values(vanillaFiles)) {
    bucket.sort(compareOrdinal);
  }

  return {
    version,
    modsCompatibilityVersion: await compatibilityVersion(gamePath),
    languages: await collectLanguages(gamePath),
    types: types.sort((left, right) => compareOrdinal(left.type, right.type)),
    enums: enums.sort((left, right) => compareOrdinal(left.id, right.id)),
    filesRead,
    vanillaFiles,
    ...(await collectLocalisation(gamePath)),
    fieldNames,
    scriptedParameters,
    meshAnimations,
    economicPlanSubplans: sortedRecord(economicPlanSubplans),
    categoryBudgetUse: sortedRecord(budgetUse),
    policyOptions: sortedRecord(policyOptions),
    guiElements: sortedRecord(guiElements),
    horizontalScrollbars: [...guiByName.values()]
      .filter((element) => element.kind === "extendedscrollbartype" && element.horizontal)
      .map((element) => element.name)
      .sort(compareOrdinal),
    scriptedVariables: [...scriptedVariables].sort(compareOrdinal),
    scriptIds: { trigger: [...triggerIds].sort(compareOrdinal), effect: [...effectIds].sort(compareOrdinal) },
  };
}

/** The blocks at the root of a file, each with its key: `@name = 1` is not one. */
function rootBlocks(document: Document): readonly (readonly [string, LoadBlock])[] {
  return document.entries.flatMap((entry): (readonly [string, LoadBlock])[] => {
    const body: Block | undefined = blockOf(entry);
    const id: string | undefined = keyOf(entry);
    return body === undefined || id === undefined || id.startsWith("@") ? [] : [[id, loadBlockOfEntries(body.entries)]];
  });
}

function sortedRecord<Value>(record: Readonly<Record<string, Value>>): Record<string, Value> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => compareOrdinal(left, right)));
}

/**
 * Modifier names taken from the keys of the game's own modifier strings.
 *
 * Case is not meaningful: vanilla writes `MOD_TRADITION_COST_MULT` for the
 * modifier its documentation calls `tradition_cost_mult`, and script uses either
 * spelling. Everything is lowercased so one comparison serves both.
 */
/** The launcher's own idea of which game version a mod must declare support for. */
async function compatibilityVersion(gamePath: string): Promise<string> {
  try {
    const raw: string = await readFile(join(gamePath, "launcher-settings.json"), "utf8");
    return /"modsCompatibilityVersion"\s*:\s*"([^"]+)"/u.exec(raw)?.[1] ?? "";
  } catch {
    return "";
  }
}

/**
 * The languages the game ships.
 *
 * A localisation file named for anything else is not read, and nothing says so:
 * the strings simply never appear. The list is the game's own, taken from the
 * file it keeps them in rather than written out here, so a language added by a
 * patch arrives with the next index.
 */
async function collectLanguages(gamePath: string): Promise<readonly string[]> {
  try {
    const text: string = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      await readFile(join(gamePath, "localisation", "languages.yml")),
    );
    const names = new Set<string>();

    for (const line of text.split(/\r?\n/u)) {
      const match: RegExpExecArray | null = /^(l_[a-z_]+):\s*$/u.exec(line.replace(/^\uFEFF/u, ""));
      if (match?.[1] !== undefined) {
        names.add(match[1]);
      }
    }

    return [...names].sort(compareOrdinal);
  } catch {
    return [];
  }
}

/**
 * One entry of a localisation file: `key:0 "text"`, or `key: "text"`.
 *
 * Indentation is optional — `astral_planes_l_english.yml` writes a few hundred
 * keys at the start of the line, and the game shows those strings — and the
 * version number is too. Every line of the 4.5.2 files that is not blank, a
 * comment or a language header has this shape: 1,516,503 of them.
 */
const LOCALISATION_ENTRY = /^\s*([^\s:#"]+):\d*\s*"/u;

async function collectLocalisation(
  gamePath: string,
): Promise<{ readonly modifierNames: readonly string[]; readonly localisationKeys: readonly string[] }> {
  // The game reads `pdx_online_assets/localisation` into the same table at
  // start-up (`main.cpp`, beside "Initialized localization: "), so its keys are
  // as good as any other's. They are the online and mod-upload screens'
  // strings, though, and `MOD_DETAILS` there is no modifier.
  const scripted: readonly string[] = await collectLocalisationFiles(join(gamePath, "localisation"));
  const online: ReadonlySet<string> = new Set(
    await collectLocalisationFiles(join(gamePath, "pdx_online_assets", "localisation")),
  );
  const files: readonly string[] = [...scripted, ...online];
  const names = new Set<string>();
  const keys = new Set<string>();

  await mapWithLimit(files, READ_CONCURRENCY, async (file): Promise<void> => {
    const text: string = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await readFile(file));

    for (const line of text.split(/\r?\n/u)) {
      const match: RegExpExecArray | null = online.has(file) ? null : /^\s*mod_([A-Za-z0-9_.]+):/iu.exec(line);

      if (match?.[1] !== undefined) {
        names.add(match[1].toLowerCase());
      }

      const entry: string | undefined = LOCALISATION_ENTRY.exec(line)?.[1];

      if (entry !== undefined) {
        keys.add(entry);
      }
    }
  });

  return {
    modifierNames: [...names].sort(compareOrdinal),
    localisationKeys: [...keys].sort(compareOrdinal),
  };
}

async function collectLocalisationFiles(directory: string): Promise<string[]> {
  let entries: readonly Dirent[];

  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }

  const groups: string[][] = await Promise.all(
    entries.map(async (entry): Promise<string[]> => {
      const path: string = join(directory, entry.name);

      if (entry.isDirectory()) {
        return collectLocalisationFiles(path);
      }

      return entry.isFile() && entry.name.toLowerCase().endsWith(".yml") ? [path] : [];
    }),
  );

  return groups.flat();
}
