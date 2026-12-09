import { describe, expect, it } from "vitest";

import { define } from "../src/builders/index.js";
import { vanillaModsCompatibilityVersion } from "../src/generated/vanilla/game-version.js";
import { vanillaGuiElements, vanillaHorizontalScrollbars } from "../src/generated/vanilla/script-facts.js";
import { defineMod, entries, repeated, type Mod } from "../src/index.js";
import { validate, type ValidationDiagnostic } from "../src/validate/index.js";

/** What this build of the game asks a mod to declare, so no test pins one release. */
const SUPPORTED_VERSION = `v${vanillaModsCompatibilityVersion}.*`;

const mod = (): Mod => defineMod({ name: "Gui", version: "1", supportedVersion: SUPPORTED_VERSION });

/** A `guiTypes` block holding these elements, in the order given. */
const gui = (...elements: readonly (readonly [string, unknown])[]) =>
  define("gui_type", "guiTypes", entries(elements.map(([key, value]): [string, unknown] => [key, value])));

const window = (name: string, body: Record<string, unknown>): readonly [string, unknown] => [
  "containerWindowType",
  { name, position: { x: 0, y: 0 }, size: { width: 200, height: 200 }, ...body },
];

const background = { name: "background", quadTextureSprite: "GFX_tiles_dark_area_cut_8" };

const found = (target: Mod, code: string): readonly ValidationDiagnostic[] =>
  validate(target).filter((diagnostic) => diagnostic.code === code);

const paths = (target: Mod, code: string): readonly string[] => found(target, code).map((each) => each.path);

/**
 * The keys an element takes are the cases of its reader in the executable
 * (`0x1c51bb0` for a window, `0x1c8fd90` for an `extendedScrollbarType`):
 * the ones the base game happens not to write are keys all the same, and the
 * ones a shared family lent every element are not.
 */
describe("the keys of an interface element", () => {
  it("takes what the reader of a window takes, and the base game never writes", () => {
    const target = mod().add(
      gui(
        window("sts_scroller", {
          background,
          drag_scroll: true,
          autohide_scrollbars: true,
          verticalScrollbar: "right_vertical_slider",
          open_position: { x: 0, y: 0 },
          closed_position: { x: 0, y: 10 },
          hide_sound: "interface",
          hint_tag: "sts",
        }),
      ),
    );

    expect(validate(target).filter((each) => each.severity === "error")).toEqual([]);
  });

  it("reads drag_scroll as a yes or no, and a list of mouse buttons as a block where a value belongs", () => {
    const target = mod().add(gui(window("sts_dragged", { background, drag_scroll: ["left", "middle"] })));

    expect(paths(target, "unexpected-block")).toEqual(["containerWindowType"]);
    expect(found(target, "unknown-field")).toEqual([]);
  });

  it("takes stepSize and its neighbours in an extendedScrollbarType", () => {
    const target = mod().add(
      gui([
        "extendedScrollbarType",
        {
          name: "sts_bar",
          position: { x: 0, y: 0 },
          size: { width: 18, height: 18 },
          tileSize: { width: 18, height: 18 },
          horizontal: true,
          minValue: 0,
          maxValue: 100,
          stepSize: 20,
          startValue: 0,
          lockable: true,
          drag: true,
          clickonly: false,
        },
      ]),
    );

    expect(found(target, "unknown-field")).toEqual([]);
  });

  it("refuses in a window what only a text box or a scrollbar reads", () => {
    const target = mod().add(gui(window("sts_wide", { background, maxHeight: 10, horizontal: true, stepSize: 1 })));

    expect(found(target, "unknown-field").map((each) => /^(\S+) is not a key/u.exec(each.message)?.[1])).toEqual([
      "horizontal",
      "maxHeight",
      "stepSize",
    ]);
  });

  it("builds a button in a window and not straight in guiTypes, and no guiButtonType in a window", () => {
    const button = { name: "sts_button", quadTextureSprite: "GFX_tiles_dark_area_cut_8" };
    const loose = mod().add(gui(["buttonType", button], ["gridBoxType", { name: "sts_grid" }]));
    const held = mod().add(gui(window("sts_holder", { background, buttonType: button })));
    const misplaced = mod().add(gui(window("sts_holder", { background, guiButtonType: button })));

    expect(found(loose, "unknown-field").map((each) => each.message.split(" ")[0])).toEqual([
      "buttonType",
      "gridBoxType",
    ]);
    expect(found(held, "unknown-field")).toEqual([]);
    expect(paths(misplaced, "unknown-field")).toEqual(["containerWindowType"]);
  });

  it("refuses a window's scrollbar in a dropDownBoxType, whose expandedWindow is where it belongs", () => {
    const refused = mod().add(
      gui(
        window("sts_holder", {
          background,
          dropDownBoxType: { name: "sts_drop", verticalScrollbar: "right_vertical_slider" },
        }),
      ),
    );
    const placed = mod().add(
      gui(
        window("sts_holder", {
          background,
          dropDownBoxType: {
            name: "sts_drop",
            expandedWindow: { name: "sts_expanded", background, verticalScrollbar: "right_vertical_slider" },
          },
        }),
      ),
    );

    expect(paths(refused, "unknown-field")).toEqual(["containerWindowType.dropDownBoxType"]);
    expect(validate(placed).filter((each) => each.severity === "error")).toEqual([]);
  });

  it("reads horizontal as a yes or no in an extendedScrollbarType and as a number in a scrollbarType", () => {
    const bar = { name: "sts_plain", slider: "a", track: "b", leftbutton: "c", rightbutton: "d" };
    const target = mod().add(gui(["scrollbarType", { ...bar, horizontal: 1 }]));

    expect(validate(target).filter((each) => each.severity === "error")).toEqual([]);
  });
});

/**
 * A window's scrollbar is looked up by name among the elements the whole
 * interface keeps, and has to be one declared as an `extendedScrollbarType`
 * (`0x1c111a0`, `gui.cpp:496`). Measured on 4.5.4: a window naming a
 * `scrollbarType` is logged as `Error: Failed to create
 * extendedScrollbarType "standardlistbox_slider".`
 */
describe("a window's scrollbars", () => {
  it("are extendedScrollbarTypes of the base game", () => {
    expect(vanillaGuiElements["extendedscrollbartype"]).toContain("right_vertical_slider");
    expect(vanillaGuiElements["scrollbartype"]).toContain("standardlistbox_slider_horizontal");
    expect(vanillaHorizontalScrollbars).toEqual(["bottom_horizontal_slider", "invisible_horizontal_slider"]);

    const target = mod().add(
      gui(
        window("sts_both", {
          background,
          verticalScrollbar: "right_vertical_slider",
          horizontalScrollbar: "bottom_horizontal_slider",
        }),
      ),
    );

    expect(validate(target)).toEqual([]);
  });

  it("may not be a scrollbarType, whichever of the two keys names it", () => {
    const target = mod().add(
      gui(
        window("sts_plain", {
          background,
          verticalScrollbar: "standardlistbox_slider",
          horizontalScrollbar: "standardlistbox_slider_horizontal",
        }),
      ),
    );
    const reported = found(target, "unresolved-reference");

    expect(reported.map((each) => [each.severity, each.path])).toEqual([
      ["error", "containerWindowType.horizontalScrollbar"],
      ["error", "containerWindowType.verticalScrollbar"],
    ]);
    expect(reported[0]?.message).toContain("declared as a scrollbarType");
    expect(reported[1]?.message).toContain('Failed to create extendedScrollbarType "standardlistbox_slider"');
  });

  it("have to be declared by someone, and are reported the same under either key", () => {
    const target = mod().add(
      gui(window("sts_lost", { background, verticalScrollbar: "sts_no_bar", horizontalScrollbar: "sts_no_hbar" })),
    );

    expect(found(target, "unresolved-reference").map((each) => [each.severity, each.path])).toEqual([
      ["error", "containerWindowType.horizontalScrollbar"],
      ["error", "containerWindowType.verticalScrollbar"],
    ]);
  });

  it("may be the mod's own, declared with define or in a file written by hand, in any case of letters", () => {
    const defined = mod().add(
      gui(
        ["extendedScrollbarType", { name: "sts_bar", horizontal: true }],
        window("sts_own", { background, horizontalScrollbar: "STS_Bar" }),
      ),
    );
    const shipped = mod().add(gui(window("sts_own", { background, verticalScrollbar: "sts_file_bar" })));
    shipped.file({
      path: "interface/sts_bars.gui",
      contents: 'guiTypes = { extendedScrollbarType = { name = "sts_file_bar" } }\n',
    });

    expect(validate(defined)).toEqual([]);
    expect(validate(shipped)).toEqual([]);
  });

  it("are checked for their direction, by the horizontal an extendedScrollbarType says", () => {
    const target = mod().add(
      gui(
        ["extendedScrollbarType", { name: "sts_upright" }],
        window("sts_swapped", {
          background,
          verticalScrollbar: "bottom_horizontal_slider",
          horizontalScrollbar: "sts_upright",
        }),
      ),
    );

    expect(found(target, "misdirected-scrollbar").map((each) => [each.severity, each.path])).toEqual([
      ["warning", "containerWindowType.horizontalScrollbar"],
      ["warning", "containerWindowType.verticalScrollbar"],
    ]);
  });

  it("need a background to take the wheel, in a window and in the expandedWindow of a drop-down", () => {
    const bare = mod().add(gui(window("sts_bare", { verticalScrollbar: "right_vertical_slider" })));
    const expanded = mod().add(
      gui(
        window("sts_holder", {
          background,
          dropDownBoxType: {
            name: "sts_drop",
            expandedWindow: { name: "sts_expanded", verticalScrollbar: "right_vertical_slider" },
          },
        }),
      ),
    );

    expect(found(bare, "missing-background").map((each) => [each.severity, each.path])).toEqual([
      ["error", "containerWindowType"],
    ]);
    expect(found(bare, "missing-background")[0]?.message).toContain("uses scrollbar but has no background");
    expect(paths(expanded, "missing-background")).toEqual(["containerWindowType.dropDownBoxType.expandedWindow"]);
  });

  it("are checked where a block read at some sizes of the screen names them", () => {
    const target = mod().add(
      gui(
        window("sts_sized", {
          background,
          drag_scroll: true,
          if_resolution: { min_width: 1000, verticalScrollbar: "sts_no_bar" },
          if_scaled_resolution: { min_height: 900, moveable: true },
        }),
      ),
    );
    const bare = mod().add(
      gui(window("sts_sized_bare", { if_resolution: { min_width: 1000, verticalScrollbar: "right_vertical_slider" } })),
    );

    expect(paths(target, "unresolved-reference")).toEqual(["containerWindowType.if_resolution.verticalScrollbar"]);
    expect(paths(target, "conflicting-fields")).toEqual(["containerWindowType.if_scaled_resolution"]);
    expect(paths(bare, "missing-background")).toEqual(["containerWindowType"]);
  });

  it("cannot be dragged by a window that is moved by the same drag", () => {
    const both = mod().add(gui(window("sts_torn", { background, moveable: true, drag_scroll: true })));
    const one = mod().add(gui(window("sts_whole", { background, moveable: false, drag_scroll: true })));

    expect(paths(both, "conflicting-fields")).toEqual(["containerWindowType.drag_scroll"]);
    expect(found(one, "conflicting-fields")).toEqual([]);
  });
});

/**
 * A window keeps what it holds by name in one table for every kind, which
 * folds case. Measured on 4.5.4: an `iconType` named `dup` and a
 * `buttonType` named `DUP` are logged as `Found duplicate buttonType "DUP"
 * in window "…"`, and the button is dropped.
 */
describe("the elements a window holds", () => {
  it("are kept by name, whatever kind each is and however its name is cased", () => {
    const target = mod().add(
      gui(
        window("sts_twice", {
          background: repeated(background, background),
          iconType: { name: "dup", spriteType: "GFX_tiles_dark_area_cut_8" },
          buttonType: { name: "DUP", quadTextureSprite: "GFX_tiles_dark_area_cut_8" },
        }),
      ),
    );
    const reported = found(target, "duplicate-element");

    expect(reported.map((each) => [each.severity, each.path])).toEqual([["error", "containerWindowType.buttonType"]]);
    expect(reported[0]?.message).toContain('Found duplicate buttonType "DUP" in window "sts_twice"');
  });

  it("take the place of the base game's element of the same name, which is said", () => {
    const target = mod().add(gui(window("EventWindow", { background }), window("sts_new_window", { background })));
    const reported = found(target, "replaces-vanilla-definition");

    expect(reported.map((each) => [each.severity, each.definition, each.path])).toEqual([
      ["warning", "guiTypes", "containerwindowtype"],
    ]);
    expect(reported[0]?.message).toContain("EventWindow");
  });

  it("each have a name", () => {
    const target = mod().add(
      gui(window("sts_nameless", { background, iconType: { spriteType: "GFX_tiles_dark_area_cut_8" } })),
    );

    expect(found(target, "missing-field").map((each) => [each.severity, each.path])).toEqual([
      ["error", "containerWindowType.iconType"],
    ]);
  });

  it("hold one of each piece: a second track is read as the scrollbar's own keys", () => {
    const piece = { name: "sts_track", quadTextureSprite: "GFX_tiles_dark_area_cut_8" };
    const target = mod().add(gui(["extendedScrollbarType", { name: "sts_bar", track: repeated(piece, piece) }]));

    expect(found(target, "duplicate-field").map((each) => [each.severity, each.path])).toEqual([
      ["error", "extendedScrollbarType.track"],
    ]);
  });
});

/**
 * What a mod builds on is loaded before it, and what that mod defines is
 * there when this one is read.
 */
describe("a mod checked with the mods it builds on", () => {
  const main = (): Mod =>
    defineMod({ name: "Sts Main", version: "1", supportedVersion: SUPPORTED_VERSION })
      .add(define("scripted_effect", "sts_open_tree", { set_country_flag: "sts_tree_open" }))
      .add(gui(["extendedScrollbarType", { name: "sts_main_bar" }]))
      // A mistake of its own, which is its own check's to report.
      .add(define("scripted_effect", "sts_broken", { sts_no_such_effect: true }))
      .localise("l_english", "sts_main_string", "Main");

  const addon = (dependencies?: readonly string[]): Mod =>
    defineMod({
      name: "Sts Addon",
      version: "1",
      supportedVersion: SUPPORTED_VERSION,
      ...(dependencies === undefined ? {} : { dependencies }),
    })
      .add(define("scripted_effect", "sts_addon_effect", { sts_open_tree: true, custom_tooltip: "sts_main_string" }))
      .add(gui(window("sts_addon_window", { background, verticalScrollbar: "sts_main_bar" })));

  it("is told what it names does not exist when checked alone", () => {
    const alone = validate(addon(["Sts Main"]));

    expect(alone.map((each) => each.code).sort()).toEqual([
      "missing-localisation",
      "unknown-field",
      "unresolved-reference",
    ]);
  });

  it("finds what they define, and is told nothing of their own mistakes", () => {
    expect(validate(addon(["Sts Main"]), { dependencies: [main()] })).toEqual([]);
  });

  it("reads no file of the base game from a directory it replaces, whichever mods it is checked with", () => {
    const hiding = (): Mod =>
      defineMod({
        name: "Sts Hiding",
        version: "1",
        supportedVersion: SUPPORTED_VERSION,
        dependencies: ["Sts Main"],
        replacePaths: ["gfx/models/portraits/biogenesis"],
      }).add(
        define(
          "model_mesh",
          "sts_mesh",
          { file: "gfx/models/portraits/biogenesis/bio_01_portrait_01_f_01.mesh" },
          { file: "portraits/sts/sts_meshes.gfx" },
        ),
      );

    expect(found(hiding(), "missing-file")).toHaveLength(1);
    expect(validate(hiding(), { dependencies: [main()] }).filter((each) => each.code === "missing-file")).toHaveLength(
      1,
    );
  });

  it("reads its definition of an authority into the one they define", () => {
    const base: Mod = defineMod({ name: "Sts Main", version: "1", supportedVersion: SUPPORTED_VERSION }).add(
      define("authority", "auth_sts", entries([["election_type", "oligarchic"]])),
    );
    const extending = (): Mod =>
      defineMod({
        name: "Sts Addon",
        version: "1",
        supportedVersion: SUPPORTED_VERSION,
        dependencies: ["Sts Main"],
      }).add(define("authority", "auth_sts", entries([["election_term_years", 10]])));

    expect(found(extending(), "missing-field").length).toBeGreaterThan(0);
    expect(validate(extending(), { dependencies: [base] }).filter((each) => each.code === "missing-field")).toEqual([]);
  });

  it("counts each call it makes of a scripted effect of theirs that registers an id", () => {
    const base: Mod = defineMod({ name: "Sts Main", version: "1", supportedVersion: SUPPORTED_VERSION }).add(
      define(
        "scripted_effect",
        "sts_gather",
        entries([
          [
            "queue_actions",
            {
              find_closest_fleet: {
                trigger: { id: "sts.find", is_ship_class: "shipclass_military" },
                found_fleet: { move_to: "this" },
              },
            },
          ],
        ]),
      ),
    );
    const caller = (id: string) =>
      define(
        "event",
        id,
        entries([
          ["is_triggered_only", true],
          ["hide_window", true],
          ["immediate", { every_owned_fleet: { sts_gather: true } }],
        ]),
        { as: "country_event" },
      );
    const calling = (...ids: readonly string[]): Mod =>
      ids.reduce(
        (target, id) => target.add(caller(id)),
        defineMod({
          name: "Sts Addon",
          version: "1",
          supportedVersion: SUPPORTED_VERSION,
          dependencies: ["Sts Main"],
        }),
      );
    const twice = validate(calling("sts_addon.1", "sts_addon.2"), { dependencies: [base] }).filter(
      (each) => each.code === "duplicate-script-id",
    );

    expect(twice.map((each) => each.definition)).toEqual(["sts_gather"]);
    expect(twice[0]?.message).toContain("2 of them");
    expect(
      validate(calling("sts_addon.1"), { dependencies: [base] }).filter((each) => each.code === "duplicate-script-id"),
    ).toEqual([]);
  });

  it("is told when its dependencies do not name one of them", () => {
    const reported = validate(addon(), { dependencies: [main()] });

    expect(reported.map((each) => [each.severity, each.code, each.definition])).toEqual([
      ["warning", "undeclared-dependency", "dependencies"],
    ]);
  });
});
