import { EnumId } from "./catalog.js";
import {
  anyValue,
  block,
  enumRef,
  field,
  literal,
  occurs,
  oneOf,
  primitive,
  ruleSet,
  ruleSetRef,
  typeRef,
} from "./ir.js";
import type { EntryRule, Occurrence, RuleSetDefinition, ValueRule } from "./ir.js";

/**
 * The elements of the interface, as the executable's own readers take them.
 *
 * A `.gui` file is read by the old interface code of the engine
 * (`clausewitz/pdx_oldgui`), not through the loop that reads a definition of
 * `common`: each element type is a class whose third virtual function reads
 * the block (`0x1c0c200` in 4.5.4, `guitype.cpp`) and whose fourth is
 * `Read(this, reader, keyId)`, a switch on the key. A key the switch has no
 * case for goes to the reader of the base class (`0x1c0bb40`), and one that
 * has none there either is an `Unexpected token` in `error.log`: the block
 * is read by the same object reader as any other (`0x1bb2280`).
 *
 * Searching for vtables that hold the generic loop never found these classes,
 * so the rules ported for them were never held to their readers. They took
 * every key of a shared family in every element, `maxHeight` in a window
 * and `horizontal` in an icon, and lacked the keys the base game happens not
 * to write: `drag_scroll` in a window, `stepSize` in an
 * `extendedScrollbarType`.
 *
 * Each element below is the cases of its reader, found by following the
 * switch for every one of the 10,006 keywords the executable registers, with
 * the address beside it. What a key holds is what the first call of its case
 * reads: a yes or no (`0x1bbf260`), a word (`0x1bb5170`), a number
 * (`0x2a98c0`, `0x1bb5790`), a pair of coordinates, or an element of its
 * own. Where the ported rule said more of a word than that, which sprite or
 * which sound it names, it is kept. The base game's 178 `.gui` files write no
 * key in any element that its reader has no case for.
 *
 * Keys are matched without regard to case, as the game matches them: its
 * keyword is `buttontype` and the base game writes `buttonType` 2,078
 * times.
 */

const yesNo: ValueRule = primitive("boolean");
const integer: ValueRule = primitive("integer");
const number: ValueRule = primitive("number");
const word: ValueRule = primitive("scalar");
const string: ValueRule = primitive("localisation");
const sound: ValueRule = typeRef("sound_effect");
const font: ValueRule = typeRef("bitmapfont");

/** A coordinate, which may be a share of the parent: `x = -50%`. */
const coordinate: ValueRule = oneOf(primitive("number"), primitive("percentage"));

/** `{ x = … y = … }`. */
const point: ValueRule = block([field("x", coordinate, occurs.optional), field("y", coordinate, occurs.optional)]);

/** `{ x = … y = … }` or `{ width = … height = … }`: the reader of a size takes either pair (`0x1c959b0`). */
const size: ValueRule = block([
  field("x", coordinate, occurs.optional),
  field("y", coordinate, occurs.optional),
  field("width", coordinate, occurs.optional),
  field("height", coordinate, occurs.optional),
]);

/** `{ top = … bottom = … left = … right = … }` (`0x1c95c20`). */
const margin: ValueRule = block([
  field("top", integer, occurs.optional),
  field("bottom", integer, occurs.optional),
  field("left", integer, occurs.optional),
  field("right", integer, occurs.optional),
]);

/** The nine places an element is anchored to (`0x1c0b7b0` compares the word with each). */
const anchor: ValueRule = enumRef(EnumId.Direction);
const fade: ValueRule = enumRef(EnumId.GuiFadeTypes);
const format: ValueRule = oneOf(enumRef(EnumId.Direction), enumRef(EnumId.StandardFormat));

/**
 * A sprite an element is drawn with. The readers of a button and of an icon
 * look the name up as they read it, and log `Inexistent sprite type` for one
 * that is not there (`buttontype.cpp:22`, `3dicontype.cpp:20`).
 */
const sprite: ValueRule = oneOf(
  typeRef("sprite"),
  typeRef("piechart"),
  typeRef("progressbartype"),
  // Three the base game draws with and defines in no file this reads.
  literal("GFX_checkbox"),
  literal("GFX_peekpassword"),
  literal("GFX_species_piechart_default"),
);

type Key = readonly [key: string, value: ValueRule, occurrence?: Occurrence];

function fields(keys: readonly Key[]): readonly EntryRule[] {
  return keys.map(([key, value, occurrence]) => field(key, value, occurrence ?? occurs.optional));
}

/** A child element, written as often as there are elements of its kind. */
function element(key: string, family: string = "gui", name: string = key): Key {
  return [key, ruleSetRef(family, name), occurs.any];
}

/**
 * The reader every element falls back on (`0x1c0bb40`, `guitype.cpp`).
 *
 * `name` is what every element is kept by: one without it is logged as
 * `Gui type at %s:%i is missing a name` (`guitype.cpp:220`). `dontRender` has
 * a case that reads nothing.
 */
function base(type: string): readonly Key[] {
  return [
    ["name", word, occurs.one],
    ["id", word],
    ["tooltip", string],
    ["tooltipText", string],
    ["pdx_tooltip", word],
    ["delayedTooltipText", string],
    ["pdx_tooltip_delayed", string],
    ["pdx_tooltip_anchor_offset", point],
    ["pdx_tooltip_anchor_orientation", anchor],
    ["hint_tag", word],
    ["hide", yesNo],
    ["tooltip_mode_enabled", yesNo],
    ["dontRender", word],
    // Read by a reader of its own (`0x1c0b9f0`) that takes the bounds and hands
    // every other key to the element it stands in.
    ["if_resolution", ruleSetRef("gui_if", type), occurs.any],
    ["if_scaled_resolution", ruleSetRef("gui_if", type), occurs.any],
  ];
}

const navigation: readonly Key[] = [
  ["navUp", word],
  ["navDown", word],
  ["navLeft", word],
  ["navRight", word],
];

/**
 * The spellings one case takes: the keywords `alwaystransparent` and
 * `allwaystransparent`, and the capital the ported rules wrote.
 */
const transparent: readonly Key[] = [
  ["alwaystransparent", yesNo],
  ["alwaysTransparent", yesNo],
  ["allwaystransparent", yesNo],
];

/**
 * A button (`0x1c59360`, `buttontype.cpp`).
 *
 * One class is behind every clickable or drawn piece of the interface: a
 * `buttonType`, a `guiButtonType`, a `checkboxType`, the `background` of a
 * window, the `track` and `slider` of a scrollbar, the `overlay` of a spinner.
 * Each is built with the same constructor (`0x1c5a370`) and read by this
 * reader.
 */
const button: readonly Key[] = [
  ["position", point],
  ["size", size],
  ["borderSize", point],
  ["orientation", anchor],
  ["format", format],
  ["vertical_alignment", enumRef(EnumId.VerticalAlignment)],
  ["scale", number],
  ["alpha", number],
  ["rotation", number],
  ["frame", integer],
  ["spriteType", sprite],
  ["quadTextureSprite", sprite],
  ["upSprite", sprite],
  ["downSprite", sprite],
  ["overSprite", sprite],
  ["dissableSprite", sprite],
  ["text", word],
  ["buttonText", word],
  ["font", font],
  ["buttonFont", font],
  ["text_offset", point],
  ["multiline", yesNo],
  ["centerPosition", yesNo],
  ["no_clicksound", yesNo],
  ["defaultSelection", yesNo],
  ["alwaystransparent", yesNo],
  ["alwaysTransparent", yesNo],
  ["clicksound", sound],
  ["oversound", sound],
  ["upsound", sound],
  ["downsound", sound],
  ["shortcut", word],
  ["shortCut", word],
  ["actionShortcut", enumRef(EnumId.Actionshortcut)],
  ["web_link", word],
  ["luaClick", word],
  ["callback_type", word],
  ["callback_argument", word],
  ["parent", word],
  ["dynamic_extra_y", number],
  ["dynamic_extra_height", number],
  ["dynamic_extra_height_max", integer],
  ...navigation,
];

/**
 * A window (`0x1c51bb0`, `containerwindowtype.cpp`).
 *
 * `moveable` and `movable` are one case, and so are `upsound` and
 * `show_sound`, `downsound` and `hide_sound`. `drag_scroll` is read as a
 * yes or no, beside `autohide_scrollbars`: other games on the same code take
 * a list of mouse buttons there, and a block written here is a
 * `Malformed token`. The two scrollbars are read as words and looked up when
 * the window is built.
 */
const windowKeys: readonly Key[] = [
  ["position", point],
  ["size", size],
  ["orientation", anchor],
  ["origo", anchor],
  ["margin", margin],
  ["clipping", yesNo],
  ["moveable", yesNo],
  ["movable", yesNo],
  ["click_to_front", yesNo],
  ["respect_parent_boundaries", yesNo],
  ["defaultSelection", yesNo],
  ["verticalScrollbar", word],
  ["horizontalScrollbar", word],
  ["autohide_scrollbars", yesNo],
  ["drag_scroll", yesNo],
  ["smooth_scrolling", yesNo],
  ["scroll_wheel_factor", number],
  ["show_position", point],
  ["hide_position", point],
  ["open_position", point],
  ["closed_position", point],
  ["peek_position", point],
  ["peek_check_top_left", point],
  ["peek_check_size", size],
  // Read as whole numbers; the base game writes `animation_time = 500.5`.
  ["animation_time", number],
  ["show_animation_time", number],
  ["hide_animation_time", number],
  ["animation_type", fade],
  ["show_animation_type", fade],
  ["hide_animation_type", fade],
  ["fade_time", integer],
  ["fade_type", fade],
  ["upsound", sound],
  ["show_sound", sound],
  ["downsound", sound],
  ["hide_sound", sound],
  ["dynamic_extra_y", number],
  ["dynamic_extra_y_max", integer],
  ["dynamic_extra_height", number],
  ["dynamic_extra_height_max", integer],
  ...navigation,
];

/**
 * What a window holds. Each kind is built by a case of the window's reader;
 * `effectButtonType` by the game's own hook, which the base reader calls for
 * a key it has no case for and which builds one in a `containerWindowType`
 * and nowhere else (`0xea93d0`). A `guiButtonType`, a `windowType` and a
 * `positionType` have no case here.
 */
const windowChildren: readonly Key[] = [
  element("background", "gui_background"),
  element("buttonType", "gui_button"),
  element("effectButtonType", "gui_button"),
  element("checkboxType"),
  element("iconType"),
  element("instantTextboxType"),
  element("editBoxType"),
  element("containerWindowType"),
  element("gridBoxType"),
  element("listBoxType"),
  element("smoothListboxType"),
  element("OverlappingElementsBoxType"),
  element("scrollbarType"),
  element("extendedScrollbarType"),
  element("spinnerType"),
  element("dropDownBoxType"),
  element("curveGraphType"),
];

/**
 * The keys of a window its drop-down box refuses. The reader of a
 * `dropDownBoxType` (`0x1c90910`) hands what it has no case for to a window
 * it holds, and has a case of its own for each of these that goes straight to
 * `Unexpected token`: they belong in its `expandedWindow`.
 */
const REFUSED_BY_DROP_DOWN: ReadonlySet<string> = new Set([
  "verticalScrollbar",
  "horizontalScrollbar",
  "show_position",
  "hide_position",
  "animation_type",
  "animation_time",
  "show_animation_type",
  "hide_animation_type",
  "show_animation_time",
  "hide_animation_time",
  "autohide_scrollbars",
  "drag_scroll",
]);

/** The two kinds of list are one class (`0x1c61b40`, `listboxtype.cpp`). A list's `background` is a word. */
const listBox: readonly Key[] = [
  ["position", point],
  ["size", size],
  ["borderSize", point],
  ["offset", point],
  ["orientation", anchor],
  ["priority", number],
  ["spacing", number],
  ["step", integer],
  ["horizontal", integer],
  ["background", word],
  ["scrollbarType", enumRef(EnumId.ScrollbarTypes)],
  // Any other word is logged as an invalid scrollbar side (`listboxtype.cpp:142`).
  ["scrollbar_side", oneOf(literal("Left"), literal("Right"), literal("left"), literal("right"))],
  ["autohide_scrollbar", yesNo],
  ["wraparound", yesNo],
  ["single_choice", yesNo],
  ["defaultSelection", yesNo],
  ...transparent,
  ["membername", word],
  ["dropDown", word],
  ["heading", word],
  ["parent", word],
  ["dynamic_extra_height", number],
  ["dynamic_extra_height_max", integer],
  ...navigation,
];

/** `0x1c8c550`. Here `horizontal` is a number, 0 or 1, where an `extendedScrollbarType` reads a yes or no. */
const scrollbar: readonly Key[] = [
  ["position", point],
  ["size", size],
  ["borderSize", point],
  ["priority", number],
  ["minValue", number],
  ["maxValue", number],
  ["stepSize", number],
  ["startValue", number],
  ["horizontal", primitive("integer", { min: 0, max: 1 })],
  ["lockable", yesNo],
  ["drag", yesNo],
  ["useRangeLimit", yesNo],
  ["defaultSelection", yesNo],
  ["scroll_speed", integer],
  ["rangeLimitMin", number],
  ["rangeLimitMax", number],
  ["rangeLimitMinIcon", word],
  ["rangeLimitMaxIcon", word],
  ["slider", word],
  ["track", word],
  ["leftbutton", word],
  ["rightbutton", word],
  ["snappoint", word],
  ["snappoint_center", word],
  ["parent", word],
  element("guiButtonType", "gui_button"),
  element("buttonType", "gui_button"),
  element("iconType"),
  element("overlay", "overlay"),
  ...navigation,
];

/** One of an element's own pieces, each a button, of which it holds one. */
function piece(key: string): Key {
  return [key, ruleSetRef("gui_background", "background"), occurs.optional];
}

interface Element {
  readonly family: string;
  readonly name: string;
  readonly keys: readonly Key[];
  readonly documentation?: string;
}

const ELEMENTS: readonly Element[] = [
  { family: "gui", name: "containerWindowType", keys: [...windowKeys, ...windowChildren] },
  { family: "gui_button", name: "buttonType", keys: button },
  { family: "gui_button", name: "guiButtonType", keys: button },
  {
    family: "gui_button",
    name: "effectButtonType",
    // `0x101ac60`: `effect`, and a button's keys.
    keys: [["effect", typeRef("button_effect"), occurs.one], ...button],
    documentation:
      "A button that runs an entry of common/button_effects. The game builds one inside a containerWindowType only.",
  },
  { family: "gui", name: "checkboxType", keys: button },
  { family: "gui_background", name: "background", keys: button },
  { family: "overlay", name: "overlay", keys: button },
  { family: "gui", name: "multiSpriteButtonType", keys: button },
  {
    // `0x1c77260`, `3dicontype.cpp`. Its cases for `text`, `font`, `buttonText`
    // and `buttonFont` only log that an icon cannot have them (`:91`), so
    // those stay unknown here.
    family: "gui",
    name: "iconType",
    keys: [
      ["position", point],
      ["3dposition", anyValue()],
      ["orientation", anchor],
      ["spriteType", sprite],
      ["quadTextureSprite", sprite],
      ["buttonMesh", word],
      ["scale", number],
      ["rotation", number],
      ["frame", integer],
      ["mirror", yesNo],
      ["centerPosition", yesNo],
      ...transparent,
      ["upper_left", anyValue()],
      ["lower_right", anyValue()],
    ],
  },
  {
    // `0x1c89f60`, `instanttextboxtype.cpp`. `textureFile` has a case that
    // reads nothing; `size` has one that logs that it is not used (`:138`),
    // so it stays unknown here: `maxWidth` and `maxHeight` are what is read.
    family: "gui",
    name: "instantTextboxType",
    keys: [
      ["position", point],
      ["borderSize", point],
      ["orientation", anchor],
      ["format", format],
      ["vertical_alignment", enumRef(EnumId.VerticalAlignment)],
      ["font", font],
      ["text", word],
      ["appendtext", word],
      ["text_color_code", enumRef(EnumId.Textcolors)],
      ["maxWidth", integer],
      ["maxHeight", integer],
      ["fixedSize", yesNo],
      ["truncate", yesNo],
      ["multiline", yesNo],
      ["ignore_special_chars", yesNo],
      ["concepts_show_missing_dlc", yesNo],
      ...transparent,
      ["scrollbarType", enumRef(EnumId.ScrollbarTypes)],
      ["textureFile", oneOf(literal(""), primitive("file"))],
      ["dynamic_extra_y", number],
      ["dynamic_extra_height", number],
      ["dynamic_extra_height_max", integer],
    ],
  },
  {
    // `0x1c89590`, `textboxtype.cpp`.
    family: "gui",
    name: "textboxType",
    keys: [
      ["position", point],
      ["borderSize", point],
      ["orientation", anchor],
      ["format", format],
      ["font", font],
      ["text", word],
      ["maxWidth", integer],
      ["maxHeight", integer],
      ["fixedSize", yesNo],
      ["textureFile", primitive("file")],
      ["textblock", anyValue()],
    ],
    documentation: "Used to show in tooltip sections",
  },
  {
    // `0x1c8ad80`, `editboxtype.cpp`. Here `instantTextBoxType` is a yes or no.
    family: "gui",
    name: "editBoxType",
    keys: [
      ["position", point],
      ["size", size],
      ["borderSize", point],
      ["orientation", anchor],
      ["font", font],
      ["text", word],
      ["text_color_code", enumRef(EnumId.Textcolors)],
      ["textureFile", oneOf(primitive("file"), word)],
      ["cursor", point],
      ["max_characters", integer],
      ["instantTextBoxType", yesNo],
      ["allow_multi_line", yesNo],
      ["wrap_text", yesNo],
      ["limited_height", yesNo],
      ["use_special_chars", yesNo],
      ["ignore_tab_navigation", yesNo],
      ["defaultSelection", yesNo],
      ["ime_text_color", anyValue()],
      ["ime_composition_background", word],
      element("overlay", "overlay"),
      ...navigation,
    ],
  },
  { family: "gui", name: "listBoxType", keys: listBox },
  { family: "gui", name: "smoothListboxType", keys: listBox },
  {
    // `0x1c64b40`, `gridbox.cpp`. A second `background` is logged as
    // `Multiple backgrounds in gridBoxType` (`:64`).
    family: "gui",
    name: "gridBoxType",
    keys: [
      ["position", point],
      ["size", size],
      ["orientation", anchor],
      ["format", format],
      ["slotSize", size],
      ["padding", margin],
      ["max_slots", point],
      ["max_slots_horizontal", integer],
      ["max_slots_vertical", integer],
      ["add_horizontal", yesNo],
      ["is_dynamic", yesNo],
      ["wraparound", yesNo],
      ["resizeparent", yesNo],
      ["defaultSelection", yesNo],
      piece("background"),
      ["dynamic_extra_height", number],
      ["dynamic_extra_height_max", integer],
      ...navigation,
    ],
  },
  {
    // `0x1c8f410`.
    family: "gui",
    name: "OverlappingElementsBoxType",
    keys: [
      ["position", point],
      ["size", size],
      ["orientation", anchor],
      ["format", format],
      ["direction", anchor],
      ["spacing", number],
      ["first_on_top", yesNo],
      ["defaultSelection", yesNo],
      ["parent", word],
      ...navigation,
    ],
  },
  { family: "gui", name: "scrollbarType", keys: scrollbar },
  {
    // `0x1c8db30`.
    family: "gui",
    name: "spinnerType",
    keys: [
      ["position", point],
      ["size", size],
      ["borderSize", point],
      ["priority", number],
      ["maxValue", number],
      ["startValue", number],
      ["horizontal", primitive("integer", { min: 0, max: 1 })],
      ["lockable", yesNo],
      ["drag", yesNo],
      ["defaultSelection", yesNo],
      ["leftbutton", word],
      ["rightbutton", word],
      ["parent", word],
      element("guiButtonType", "gui_button"),
      element("buttonType", "gui_button"),
      element("iconType"),
      element("overlay", "overlay"),
      ...navigation,
    ],
  },
  {
    // `0x1c8fd90`, `extendedscrollbartype.cpp`: the scrollbar of a window.
    // Each of its five pieces is a button, and a second one of a kind is
    // logged (`Multiple track elements in scrollbarType`, `:53` to `:102`).
    // `horizontal` is read as a yes or no, and is what the window that names
    // the bar checks it by.
    family: "gui",
    name: "extendedScrollbarType",
    keys: [
      ["position", point],
      ["size", size],
      ["tileSize", size],
      ["minValue", number],
      ["maxValue", number],
      ["stepSize", number],
      ["startValue", number],
      ["horizontal", yesNo],
      ["lockable", yesNo],
      ["drag", yesNo],
      ["clickonly", yesNo],
      ["defaultSelection", yesNo],
      piece("background"),
      piece("track"),
      piece("slider"),
      piece("increaseButton"),
      piece("decreaseButton"),
      ...navigation,
    ],
  },
  {
    // `0x1c90910`, `dropdownboxtype.cpp`. One `expandButton` and one
    // `expandedWindow`: a second of either is logged (`:47`, `:60`). The
    // rest is its header, read by the reader of a window.
    family: "gui",
    name: "dropDownBoxType",
    keys: [
      ["expandButton", ruleSetRef("gui_background", "background"), occurs.optional],
      ["expandedWindow", ruleSetRef("gui", "containerWindowType"), occurs.optional],
      ["contractOnLeave", yesNo],
      ["hideHeaderOnExpand", yesNo],
      ["expandedOnTop", yesNo],
      ["actionShortcut", enumRef(EnumId.Actionshortcut)],
      ...[...windowKeys, ...windowChildren].filter(([key]) => !REFUSED_BY_DROP_DOWN.has(key)),
    ],
  },
  {
    // `0x1c82770`.
    family: "gui",
    name: "curveGraphType",
    keys: [
      ["position", point],
      ["size", size],
      ["spriteType", sprite],
    ],
  },
  {
    // `0x1c91210`.
    family: "gui",
    name: "positionType",
    keys: [
      ["position", point],
      ["dynamic_extra_y", number],
      ["dynamic_extra_height", number],
    ],
    documentation: "Used to set a position of entire containers or elements",
  },
  {
    // `0x1c7f040`: the window of the interface code before
    // `containerWindowType`. Its `background` and its borders are words.
    family: "gui",
    name: "windowType",
    keys: [
      ["position", point],
      ["size", size],
      ["orientation", anchor],
      ["priority", number],
      ["parent", word],
      ["background", word],
      ["horizontalBorder", word],
      ["verticalBorder", word],
      ["verticalScrollbar", word],
      ["horizontalScrollbar", word],
      ["moveable", yesNo],
      ["fullScreen", yesNo],
      ["click_to_front", yesNo],
      ["show_position", point],
      ["hide_position", point],
      ["animation_time", number],
      ["animation_type", fade],
      ["upsound", sound],
      ["downsound", sound],
      element("guiButtonType", "gui_button"),
      element("multiSpriteButtonType"),
      element("checkboxType"),
      element("iconType"),
      element("textboxType"),
      element("instantTextboxType"),
      element("editBoxType"),
      element("listBoxType"),
      element("smoothListboxType"),
      element("OverlappingElementsBoxType"),
      element("scrollbarType"),
      element("spinnerType"),
      element("dropDownBoxType"),
      element("curveGraphType"),
      element("windowType"),
    ],
  },
  // The four below are kinds the factory still builds and the base game no
  // longer writes: `0x1c910a0`, `0x1c8e6a0`, `0x1c8ee40`, `0x1c91b20`.
  { family: "gui", name: "layout", keys: [element("positionType")] },
  {
    family: "gui",
    name: "radioButtonGroupType",
    keys: [
      ["radioButton", anyValue(), occurs.any],
      ["priority", number],
      ["parent", word],
      element("guiButtonType", "gui_button"),
    ],
  },
  {
    family: "gui",
    name: "scrollbargroupType",
    keys: [
      ["radioScrollbar", anyValue(), occurs.any],
      ["priority", number],
      ["parent", word],
      element("scrollbarType"),
    ],
  },
  {
    family: "gui",
    name: "dropDownMenuType",
    keys: [
      ["position", point],
      ["orientation", anchor],
      ["priority", number],
      ["parent", word],
      ["dropDown", word],
      ["heading", word],
    ],
  },
];

/** The four bounds an `if_resolution` or `if_scaled_resolution` block is read under. */
const bounds: readonly Key[] = [
  ["min_width", integer],
  ["max_width", integer],
  ["min_height", integer],
  ["max_height", integer],
];

function elementRuleSets(): readonly RuleSetDefinition[] {
  const out: RuleSetDefinition[] = [];

  for (const each of ELEMENTS) {
    const keys: readonly Key[] = [...each.keys, ...base(each.name)];

    out.push(
      ruleSet({
        family: each.family,
        name: each.name,
        single: false,
        operator: "=",
        value: block(fields(keys)),
        ...(each.documentation === undefined ? {} : { documentation: each.documentation }),
      }),
    );

    // What the element takes, under a condition: nothing in it is required,
    // the name least of all.
    out.push(
      ruleSet({
        family: "gui_if",
        name: each.name,
        single: false,
        operator: "=",
        value: block(
          fields([
            ...bounds,
            ...keys.map(([key, value, occurrence]): Key => [
              key,
              value,
              occurrence === undefined || occurrence === occurs.one ? occurs.optional : occurrence,
            ]),
          ]),
        ),
      }),
    );
  }

  return out;
}

/** The rule-set families this file is the whole of: what the port said of them is not read. */
export const GUI_FAMILIES: ReadonlySet<string> = new Set([
  "gui",
  "gui_background",
  "gui_button",
  "gui_button_element",
  "gui_if",
  "gui_localisation",
  "gui_navigation",
  "gui_sound",
  "gui_sprite",
  "gui_standard_element",
  "overlay",
]);

export const guiRuleSets: readonly RuleSetDefinition[] = elementRuleSets();

/** What a `containerWindowType` takes, for a type that is one written under its own name. */
export const guiWindowEntries: readonly EntryRule[] = fields([
  ...windowKeys,
  ...windowChildren,
  ...base("containerWindowType"),
]);

/**
 * What `guiTypes = { }` holds.
 *
 * Each key of the block is handed to one factory (`0x1c12730`), which builds
 * an element for nineteen words and answers any other with `Unexpected
 * token`: a `buttonType`, a `gridBoxType` or a `checkboxType` written
 * straight into `guiTypes` is not built, where the ported rules took every
 * element there. What it builds is kept by name for the whole interface
 * (`0x1c12350`), which is how a window finds its scrollbar.
 */
export const guiTopLevel: readonly EntryRule[] = fields([
  element("containerWindowType"),
  element("windowType"),
  element("positionType"),
  element("guiButtonType", "gui_button"),
  element("iconType"),
  element("instantTextboxType"),
  element("textboxType"),
  element("editBoxType"),
  element("listBoxType"),
  element("OverlappingElementsBoxType"),
  element("scrollbarType"),
  element("extendedScrollbarType"),
  element("spinnerType"),
  element("dropDownBoxType"),
  element("curveGraphType"),
  element("layout"),
  element("radioButtonGroupType"),
  element("scrollbargroupType"),
  element("dropDownMenuType"),
]);
