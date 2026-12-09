import type { GuiElement } from "./load-facts.js";
import type { LoadBlock, LoadCheckContext, LoadEntry, LoadFinding, LoadValue } from "./load-checks.js";

/**
 * What the game checks of the interface as it reads it and as it builds a
 * window from it.
 *
 * Read out of the old interface code of the 4.5.4 executable
 * (`clausewitz/pdx_oldgui/graphics`), each check at the address given beside
 * it, and then measured: a mod holding each mistake was loaded into 4.5.4, one
 * of its windows written over the main menu's `frontend_background` so that
 * the game built it, and every line quoted here as going to `error.log` was
 * read back from that log. The checks made while a `.gui` file is read hold
 * of the base game, whose 178 files load without one of these lines.
 */

function valuesOf(block: LoadBlock, key: string): readonly LoadValue[] {
  const wanted: string = key.toLowerCase();
  return block.entries.filter((entry) => entry.key?.toLowerCase() === wanted).map((entry) => entry.value);
}

function scalarOf(value: LoadValue | undefined): string | undefined {
  return value?.kind === "scalar" ? value.text : undefined;
}

function isYes(value: LoadValue | undefined): boolean {
  return value?.kind === "scalar" && value.text.toLowerCase() === "yes";
}

/** A value only the game can work out: `@name`, a parameter. */
function isIndirect(text: string): boolean {
  return text.startsWith("@") || text.includes("$") || text.includes("[");
}

function join(path: string, key: string): string {
  return path.length === 0 ? key : `${path}.${key}`;
}

/**
 * The keys an element is written under, lower-cased as the game folds them:
 * the nineteen kinds `guiTypes` builds, the kinds a window builds besides,
 * and the pieces an element holds that are buttons of their own. Each is read
 * by the element loop (`0x1c0c200`) when what is written under it is a block.
 */
const ELEMENT_KEYS: ReadonlySet<string> = new Set([
  "background",
  "buttontype",
  "checkboxtype",
  "containerwindowtype",
  "curvegraphtype",
  "decreasebutton",
  "dropdownboxtype",
  "dropdownmenutype",
  "editboxtype",
  "effectbuttontype",
  "expandbutton",
  "expandedwindow",
  "extendedscrollbartype",
  "gridboxtype",
  "guibuttontype",
  "icontype",
  "increasebutton",
  "instanttextboxtype",
  "layout",
  "listboxtype",
  "multispritebuttontype",
  "overlappingelementsboxtype",
  "overlay",
  "positiontype",
  "radiobuttongrouptype",
  "scrollbargrouptype",
  "scrollbartype",
  "slider",
  "smoothlistboxtype",
  "spinnertype",
  "textboxtype",
  "track",
  "windowtype",
]);

/** The keys whose block is read by the reader of a window (`0x1c51bb0`). */
const WINDOW_KEYS: ReadonlySet<string> = new Set(["containerwindowtype", "expandedwindow"]);

/**
 * The children a window keeps by name, in one table for all kinds
 * (`+0x2d0` of the window type): every element its reader builds but a
 * `background`, which goes into a list of its own.
 */
const NAMED_CHILDREN: ReadonlySet<string> = new Set([
  "buttontype",
  "checkboxtype",
  "containerwindowtype",
  "curvegraphtype",
  "dropdownboxtype",
  "editboxtype",
  "effectbuttontype",
  "extendedscrollbartype",
  "gridboxtype",
  "icontype",
  "instanttextboxtype",
  "listboxtype",
  "overlappingelementsboxtype",
  "scrollbartype",
  "smoothlistboxtype",
  "spinnertype",
]);

/**
 * The pieces an element reads once.
 *
 * A second one is logged, `Multiple track elements in scrollbarType "…"`, and
 * its block is not read as a piece nor skipped: what it holds is read as keys
 * of the element itself, its `name` renaming the element, and its closing
 * brace ends the element early. The element's own brace then ends `guiTypes`,
 * and every element after it in the file is an `Unexpected token`. Measured
 * on 4.5.4 with a second `track`.
 */
const SINGLE_PIECES: Readonly<Record<string, readonly string[]>> = {
  // `dropdownboxtype.cpp:47` and `:60`.
  dropdownboxtype: ["expandButton", "expandedWindow"],
  // `extendedscrollbartype.cpp:53` to `:102`.
  extendedscrollbartype: ["track", "slider", "background", "increaseButton", "decreaseButton"],
  // `gridbox.cpp:64`.
  gridboxtype: ["background"],
};

const BOUNDED: readonly string[] = ["if_resolution", "if_scaled_resolution"];

/** `moveable` and `movable` are one case of the window's reader. */
const MOVED: readonly string[] = ["moveable", "movable"];
const DRAGGED: readonly string[] = ["drag_scroll"];

/**
 * The blocks an element holds that are read only at some sizes of the screen,
 * each with the key it is written under. What such a block writes is handed to
 * the element it stands in (`0x1c0b9f0`): at those sizes it is the element's
 * own, read after the rest.
 */
function boundedBlocks(element: LoadBlock): readonly (readonly [string, LoadBlock])[] {
  return element.entries.flatMap((entry): (readonly [string, LoadBlock])[] =>
    entry.key !== undefined && entry.value.kind === "block" && BOUNDED.includes(entry.key.toLowerCase())
      ? [[entry.key, entry.value]]
      : [],
  );
}

/** The yes or no a block's last word under one of these keys says; nothing where none is written. */
function flagOf(block: LoadBlock, keys: readonly string[]): boolean | undefined {
  const written: LoadEntry | undefined = block.entries
    .filter((entry) => entry.key !== undefined && keys.includes(entry.key.toLowerCase()))
    .at(-1);
  return written === undefined ? undefined : isYes(written.value);
}

interface Scrollbar {
  /** `verticalScrollbar` or `horizontalScrollbar`, as written. */
  readonly key: string;
  /** Where it is written, from the window: the key, behind the `if_resolution` that holds it. */
  readonly path: string;
  readonly vertical: boolean;
  readonly name: string;
}

/**
 * The scrollbars a window names: the last word written under each key, as its
 * reader keeps it, and the one each block read at some sizes of the screen
 * names in its place.
 */
function scrollbarsOf(window: LoadBlock): readonly Scrollbar[] {
  const found: Scrollbar[] = [];

  const read = (block: LoadBlock, prefix: string): void => {
    for (const vertical of [true, false]) {
      const wanted: string = vertical ? "verticalscrollbar" : "horizontalscrollbar";
      const entry: LoadEntry | undefined = block.entries.filter((each) => each.key?.toLowerCase() === wanted).at(-1);
      const name: string | undefined = scalarOf(entry?.value);
      if (entry?.key !== undefined && name !== undefined && name.length > 0) {
        found.push({ key: entry.key, path: join(prefix, entry.key), vertical, name });
      }
    }
  };

  read(window, "");
  for (const [key, bounded] of boundedBlocks(window)) {
    read(bounded, key);
  }

  return found;
}

/**
 * A window's scrollbars.
 *
 * The window type's own check (`0x1c53e00`, `containerwindowtype.cpp:540`)
 * logs `Window "…" uses scrollbar but has no background.` for one that names
 * either bar and holds no `background`. The wheel and the drag that move a
 * window's content are taken by its backgrounds, and so is the hand that
 * moves a `moveable` window (`0x1c225e0` ties each handler to every
 * background the window has, and to nothing else).
 *
 * When the window is built each bar is looked up by its name
 * (`0x1c22a00`, through `0x1c111a0`, `gui.cpp:496`): among the elements the
 * whole interface keeps, and it has to be one declared as an
 * `extendedScrollbarType`. Any other name, a `scrollbarType`'s among them,
 * is logged as `Error: Failed to create extendedScrollbarType "…"`, the
 * window as one that `Can not set vertical scrollbar for "…", scrollbar
 * element "…" is missing.` (`containerwindow.cpp:2906`), and the window has
 * no bar: what lies beyond its edge cannot be reached. A bar that is found is
 * checked for its direction, `Vertical scrollbar for "…" is faulty,
 * scrollbar element "…" is set as horizontal.` (`:2913`, and `:2936` the
 * other way round) — on the game's own channel rather than the error one,
 * which a start without its debug options writes to no file: the bar is
 * taken as it is, laid out along the wrong side.
 *
 * And a window that says both `moveable` and `drag_scroll` is logged as
 * having `both maveable and dragscroll set and behavior can not be both so
 * ignoring` (`:2867`): the drag is tied to neither.
 */
function windowChecks(window: LoadBlock, path: string, context: LoadCheckContext): readonly LoadFinding[] {
  const findings: LoadFinding[] = [];
  const name: string = scalarOf(valuesOf(window, "name").at(-1)) ?? "with no name";
  const bars: readonly Scrollbar[] = scrollbarsOf(window);
  // A background written for some sizes of the screen may be the only one.
  const backgrounds: boolean =
    valuesOf(window, "background").length > 0 ||
    boundedBlocks(window).some(([, bounded]) => bounded.open || valuesOf(bounded, "background").length > 0);

  if (bars.length > 0 && !backgrounds && !window.open) {
    findings.push({
      code: "missing-background",
      severity: "error",
      path,
      message: `The window ${name} names a scrollbar and has no background. The game logs 'Window "${name}" uses scrollbar but has no background.': it is a window's backgrounds that take the wheel and the drag its content is scrolled by. Give it one, as every scrolling window of the base game has: background = { name = "background" quadTextureSprite = "GFX_…" }.`,
    });
  }

  for (const bar of bars) {
    if (isIndirect(bar.name) || context.guiElement === undefined) {
      continue;
    }

    const found: GuiElement | undefined = context.guiElement(bar.name);
    const side: string = bar.vertical ? "vertical" : "horizontal";

    if (found === undefined || found.kind !== "extendedscrollbartype") {
      const what: string =
        found === undefined
          ? "names no element of the interface that the base game or this mod declares"
          : `names ${found.name}, which is declared as a ${found.kind === "scrollbartype" ? "scrollbarType, the kind a list box or a text box takes" : found.kind}`;
      const missing: string = bar.vertical
        ? ` and 'Can not set vertical scrollbar for "${name}", scrollbar element "${bar.name}" is missing.'`
        : "";
      findings.push({
        code: "unresolved-reference",
        severity: "error",
        path: join(path, bar.path),
        message: `${bar.key} = ${bar.name} ${what}. A window's scrollbar has to be an extendedScrollbarType, declared in a guiTypes block by that name: the game logs 'Error: Failed to create extendedScrollbarType "${bar.name}"' when it builds the window${missing}, and the window gets no ${side} bar, so what lies beyond its edge cannot be reached. The base game's are ${bar.vertical ? "right_vertical_slider and right_vertical_slider_s" : "bottom_horizontal_slider and invisible_horizontal_slider"}.`,
      });
      continue;
    }

    if (found.horizontal === bar.vertical) {
      findings.push({
        code: "misdirected-scrollbar",
        path: join(path, bar.path),
        message: bar.vertical
          ? `${bar.key} = ${bar.name} names an extendedScrollbarType that says horizontal = yes. The game checks the direction when it builds the window and calls the bar faulty ('Vertical scrollbar for "${name}" is faulty, scrollbar element "${bar.name}" is set as horizontal.'), a line a normal start writes to no log: the window gets a bar laid out for the other direction. Name a vertical one, such as right_vertical_slider.`
          : `${bar.key} = ${bar.name} names an extendedScrollbarType that does not say horizontal = yes. The game checks the direction when it builds the window and calls the bar faulty ('Horizontal scrollbar for "${name}" is faulty, scrollbar element "${bar.name}" is set as vertical.'), a line a normal start writes to no log: the window gets a bar laid out for the other direction. Name a horizontal one, such as bottom_horizontal_slider, or write horizontal = yes in the one named.`,
      });
    }
  }

  // The window as it stands, and once more for each block read at some sizes
  // of the screen, whose words are read over the window's own.
  const own = {
    where: "drag_scroll",
    moved: flagOf(window, MOVED) ?? false,
    dragged: flagOf(window, DRAGGED) ?? false,
    background: valuesOf(window, "background").length > 0,
  };
  const torn = [
    own,
    ...boundedBlocks(window).map(([key, bounded]) => ({
      where: key,
      moved: flagOf(bounded, MOVED) ?? own.moved,
      dragged: flagOf(bounded, DRAGGED) ?? own.dragged,
      background: own.background || valuesOf(bounded, "background").length > 0,
    })),
  ].find((version) => version.moved && version.dragged && version.background);

  if (torn !== undefined) {
    findings.push({
      code: "conflicting-fields",
      path: join(path, torn.where),
      message: `The window ${name} is both moveable and drag_scroll. A drag on its background can move the window or scroll it, and the game ties it to neither: it logs 'Window "${name}" has both maveable and dragscroll set and behavior can not be both so ignoring.' Keep the one that is meant.`,
    });
  }

  // One table for every kind: a button and an icon of one name are two of a
  // name. The table folds case (`0x1bbe780`), and the second element is
  // logged and thrown away (`containerwindowtype.cpp:164` to `:520`).
  const seen = new Map<string, string>();

  for (const entry of window.entries) {
    const kind: string | undefined = entry.key?.toLowerCase();
    if (entry.key === undefined || kind === undefined || !NAMED_CHILDREN.has(kind) || entry.value.kind !== "block") {
      continue;
    }
    const child: string | undefined = scalarOf(valuesOf(entry.value, "name").at(-1));
    if (child === undefined || child.length === 0 || isIndirect(child)) {
      continue;
    }
    const first: string | undefined = seen.get(child.toLowerCase());
    if (first === undefined) {
      seen.set(child.toLowerCase(), entry.key);
      continue;
    }
    const two: string = first === entry.key ? `two ${entry.key} blocks` : `a ${first} and this ${entry.key}`;
    findings.push({
      code: "duplicate-element",
      severity: "error",
      path: join(path, entry.key),
      message: `The window ${name} holds two elements named ${child}: ${two}. A window keeps what it holds by name, whatever kind each is and without regard to case, and the game drops the second: it logs 'Found duplicate ${entry.key} "${child}" in window "${name}".' Give each its own name.`,
    });
  }

  return findings;
}

/** One element and what it holds, to any depth. */
function elementChecks(
  key: string,
  element: LoadBlock,
  path: string,
  context: LoadCheckContext,
  findings: LoadFinding[],
): void {
  const kind: string = key.toLowerCase();

  // `Gui type at %s:%i is missing a name` (`0x1c0c200`, `guitype.cpp:220`):
  // asked of every element once its block is read.
  if (!element.open && valuesOf(element, "name").length === 0) {
    findings.push({
      code: "missing-field",
      severity: "error",
      path,
      message: `This ${key} has no name. Every element of the interface is kept by its name, and the game logs "Gui type at <file>:<line> is missing a name" for one that has none: nothing can find it, and in a window it shares the empty name with every other element left without one.`,
    });
  }

  for (const piece of SINGLE_PIECES[kind] ?? []) {
    const written: number = valuesOf(element, piece).filter((value) => value.kind === "block").length;
    if (written > 1) {
      findings.push({
        code: "duplicate-field",
        severity: "error",
        path: join(path, piece),
        message: `This ${key} writes ${piece} ${String(written)} times. The game reads the first and logs each one after it ("Multiple ${piece} elements"), and it does not skip the block it refuses: what that block holds is read as keys of the ${key} itself, a name in it renaming the ${key}, and its closing brace ends the ${key} early, so that the brace meant for the ${key} ends guiTypes and every element after it in the file is lost.`,
      });
    }
  }

  if (WINDOW_KEYS.has(kind)) {
    findings.push(...windowChecks(element, path, context));
  }

  children(element, path, context, findings);

  for (const bounded of BOUNDED) {
    for (const value of valuesOf(element, bounded)) {
      if (value.kind === "block") {
        children(value, join(path, bounded), context, findings);
      }
    }
  }
}

function children(block: LoadBlock, path: string, context: LoadCheckContext, findings: LoadFinding[]): void {
  for (const entry of block.entries) {
    if (entry.key !== undefined && entry.value.kind === "block" && ELEMENT_KEYS.has(entry.key.toLowerCase())) {
      elementChecks(entry.key, entry.value, join(path, entry.key), context, findings);
    }
  }
}

/** Everything the checks above find in one `guiTypes` block. */
export function guiChecks(body: LoadBlock, context: LoadCheckContext): readonly LoadFinding[] {
  const findings: LoadFinding[] = [];
  children(body, "", context, findings);
  return findings;
}
