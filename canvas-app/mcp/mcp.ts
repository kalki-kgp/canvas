// The Canvas MCP server's logic. The native shell exposes it over HTTP at
// /mcp (streamable HTTP, JSON responses) and hands each JSON-RPC message to
// `window.canvasMCP.handle()`, so tools act on the live editor.

import {
  CaptureUpdateAction,
  THEME,
  convertToExcalidrawElements,
  exportScene,
  getCommonBounds,
  getNonDeletedElements,
  getVisibleSceneBounds,
  newElementWith,
} from "@excalidraw/excalidraw";
import { getDataURL } from "@excalidraw/excalidraw/data/blob";
import { MERMAID_TO_EXCALIDRAW_CONFIG } from "@excalidraw/excalidraw/mermaid";

import {
  DEFAULT_FONT_FAMILY,
  getLineHeight,
  randomId,
  randomInteger,
} from "@excalidraw/common";
import {
  Scene,
  addElementsToFrame,
  duplicateElements,
  getBoundTextElement,
  getElementBounds,
  isArrowElement,
  isBindableElement,
  isFrameLikeElement,
  isLinearElement,
  newFrameElement,
  redrawTextBoundingBox,
  updateBoundElements,
} from "@excalidraw/element";

import type { LibraryItem } from "@excalidraw/excalidraw/types";

import type { ExcalidrawElementSkeleton } from "@excalidraw/element/transform";

import type {
  ElementsMap,
  ExcalidrawElement,
  ExcalidrawFrameLikeElement,
  ExcalidrawTextElement,
  NonDeletedExcalidrawElement,
} from "@excalidraw/element/types";

import { navigate } from "../App";
import { libraryAdapter } from "../data/importExport";
import {
  createScene,
  getIndex,
  getSceneMeta,
  renameScene,
} from "../data/store";
import { getSession, waitForSession } from "../editor/session";
import { getSlides, slideName } from "../editor/slides";

import type { EditorSession } from "../editor/session";

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

type Tool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: any) => Promise<Content[] | string | object>;
};

type Bounds = readonly [number, number, number, number];
type Area = { x: number; y: number; width: number; height: number };

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const AREA_SCHEMA = {
  type: "object",
  properties: {
    x: { type: "number" },
    y: { type: "number" },
    width: { type: "number" },
    height: { type: "number" },
  },
  required: ["x", "y", "width", "height"],
  additionalProperties: false,
};

/** the default ink: dark on a light canvas, light on a dark one */
const INK = "#1e1e1e";
/** space between a frame and what it holds when it's sized to fit */
const FRAME_PADDING = 20;

const requireSession = (): EditorSession => {
  const session = getSession();
  if (!session) {
    throw new Error(
      "No scene is open. Use list_scenes + open_scene, or create_scene first.",
    );
  }
  return session;
};

const live = (session: EditorSession) =>
  getNonDeletedElements(session.api.getSceneElements());

const round = (n: number) => Math.round(n * 10) / 10;

const isNum = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n);

/** whether an element has a position and size it can be drawn with */
const hasGeometry = (el: ExcalidrawElement) =>
  isNum(el.x) &&
  isNum(el.y) &&
  isNum(el.width) &&
  isNum(el.height) &&
  (!("points" in el) || el.points.every(([px, py]) => isNum(px) && isNum(py)));

const isLabel = (el: ExcalidrawElement) =>
  el.type === "text" && !!(el as ExcalidrawTextElement).containerId;

const toBounds = ({ x, y, width, height }: Area): Bounds => [
  x,
  y,
  x + width,
  y + height,
];

const intersects = (a: Bounds, b: Bounds) =>
  a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];

const contains = (outer: Bounds, inner: Bounds) =>
  outer[0] <= inner[0] &&
  outer[1] <= inner[1] &&
  outer[2] >= inner[2] &&
  outer[3] >= inner[3];

const parseArea = (area: any, name = "area"): Area => {
  const { x, y, width, height } = area ?? {};
  if (![x, y, width, height].every(isNum) || width <= 0 || height <= 0) {
    throw new Error(
      `${name} must be {x, y, width, height} with a positive width and height`,
    );
  }
  return { x, y, width, height };
};

const textOf = (
  el: ExcalidrawElement,
  byId: { get(id: string): ExcalidrawElement | undefined },
) => {
  if (el.type === "text") {
    return (el as ExcalidrawTextElement).text;
  }
  if (isFrameLikeElement(el)) {
    return el.name ?? "";
  }
  const ref = el.boundElements?.find((b) => b.type === "text");
  const label = ref && byId.get(ref.id);
  return label && label.type === "text" ? label.text : "";
};

const clip = (s: string, n = 40) =>
  s.length > n ? `${s.slice(0, n - 1)}…` : s;

/** compact, LLM-friendly view of an element */
const describe = (
  el: NonDeletedExcalidrawElement,
  byId: Map<string, NonDeletedExcalidrawElement>,
  childCounts?: Map<string, number>,
) => {
  if (!hasGeometry(el)) {
    return { id: el.id, type: el.type, broken: "no valid position or size" };
  }
  const out: Record<string, unknown> = {
    id: el.id,
    type: el.type,
    x: round(el.x),
    y: round(el.y),
    width: round(el.width),
    height: round(el.height),
  };
  if (el.angle) {
    out.angle = round(el.angle);
  }
  if (el.strokeColor !== INK) {
    out.strokeColor = el.strokeColor;
  }
  if (el.backgroundColor !== "transparent") {
    out.backgroundColor = el.backgroundColor;
  }
  if (el.frameId) {
    out.frameId = el.frameId;
  }
  if (el.groupIds.length) {
    out.groupIds = el.groupIds;
  }
  if (el.link) {
    out.link = el.link;
  }
  if (el.locked) {
    out.locked = true;
  }
  if (el.type === "text") {
    out.text = el.text;
    out.fontSize = el.fontSize;
    out.fontFamily = el.fontFamily;
    if (el.containerId) {
      out.containerId = el.containerId;
    }
  }
  const labelRef = el.boundElements?.find((b) => b.type === "text");
  if (labelRef) {
    const text = byId.get(labelRef.id) as ExcalidrawTextElement | undefined;
    if (text) {
      out.label = text.text;
      out.labelId = text.id;
      out.labelFontSize = text.fontSize;
      if (text.strokeColor !== INK) {
        out.labelColor = text.strokeColor;
      }
    }
  }
  if (isNum(el.customData?.labelPadding)) {
    out.labelPadding = el.customData!.labelPadding;
  }
  if (isFrameLikeElement(el)) {
    out.name = el.name;
    out.children = childCounts?.get(el.id) ?? 0;
  }
  if (el.type === "arrow" || el.type === "line") {
    out.points = el.points.map(([px, py]) => [round(px), round(py)]);
    if (el.type === "arrow") {
      if ((el as { elbowed?: boolean }).elbowed) {
        out.elbowed = true;
      }
      if (el.startBinding) {
        out.startId = el.startBinding.elementId;
      }
      if (el.endBinding) {
        out.endId = el.endBinding.elementId;
      }
    }
  }
  return out;
};

// ---------------------------------------------------------------------------
// drafts: every change is made on a copy of the scene, checked, then
// committed in one step (one undo entry for the user, and for `undo`)
// ---------------------------------------------------------------------------

type Draft = {
  session: EditorSession;
  originals: readonly ExcalidrawElement[];
  /** copies of the scene's elements (deleted ones included), in order */
  elements: ExcalidrawElement[];
  byId: Map<string, ExcalidrawElement>;
  scene: Scene;
};

const startDraft = (session: EditorSession): Draft => {
  const originals = session.api.getSceneElementsIncludingDeleted();
  const elements = originals.map(
    (el) => structuredClone(el) as ExcalidrawElement,
  );
  return {
    session,
    originals,
    elements,
    byId: new Map(elements.map((el) => [el.id, el])),
    scene: new Scene(elements, { skipValidation: true }),
  };
};

const resync = (draft: Draft) => {
  draft.scene.replaceAllElements(draft.elements, { skipValidation: true });
};

const draftAdd = (draft: Draft, added: readonly ExcalidrawElement[]) => {
  for (const el of added) {
    draft.elements.push(el);
    draft.byId.set(el.id, el);
  }
  resync(draft);
};

const mutate = (
  draft: Draft,
  el: ExcalidrawElement,
  updates: Record<string, unknown>,
) =>
  draft.scene.mutateElement(el as any, updates as any, {
    informMutation: false,
    isDragging: false,
  });

const map = (draft: Draft) =>
  draft.scene.getNonDeletedElementsMap() as unknown as ElementsMap;

const alive = (draft: Draft, id: unknown) => {
  const el = typeof id === "string" ? draft.byId.get(id) : undefined;
  return el && !el.isDeleted ? el : undefined;
};

type HistoryEntry = {
  sceneId: string;
  tool: string;
  /** each changed element as it was (null: it was added) */
  before: Map<string, ExcalidrawElement | null>;
  /** each changed element's version right after the change */
  after: Map<string, number>;
};

const history: HistoryEntry[] = [];
const HISTORY_LIMIT = 50;

/**
 * Applies a draft to the scene. Refuses (changing nothing) if any changed
 * element would be left without a valid position or size.
 */
const commit = (draft: Draft, tool: string) => {
  const { session } = draft;
  const originals = new Map(draft.originals.map((el) => [el.id, el]));
  const before = new Map<string, ExcalidrawElement | null>();
  const next = draft.elements.map((el) => {
    const original = originals.get(el.id);
    if (original && original.version === el.version) {
      return original;
    }
    before.set(el.id, original ?? null);
    return el;
  });
  const bad = [...before.keys()]
    .map((id) => draft.byId.get(id)!)
    .filter((el) => !el.isDeleted && !hasGeometry(el));
  if (bad.length) {
    throw new Error(
      `Nothing was changed: ${bad
        .map((el) => `${el.type} ${el.id}`)
        .join(", ")} would have no valid position or size.`,
    );
  }
  if (!before.size) {
    return 0;
  }
  session.api.updateScene({
    elements: next,
    captureUpdate: CaptureUpdateAction.IMMEDIATELY,
  });
  const versions = new Map(
    session.api
      .getSceneElementsIncludingDeleted()
      .map((el) => [el.id, el.version]),
  );
  history.push({
    sceneId: session.sceneId,
    tool,
    before,
    after: new Map([...before.keys()].map((id) => [id, versions.get(id)!])),
  });
  if (history.length > HISTORY_LIMIT) {
    history.shift();
  }
  return before.size;
};

/** scrolls the user's view so newly added elements are visible */
const revealIfOffscreen = (
  session: EditorSession,
  added: readonly ExcalidrawElement[],
) => {
  const drawn = added.filter((el) => !el.isDeleted && hasGeometry(el));
  if (!drawn.length) {
    return;
  }
  const [ax1, ay1, ax2, ay2] = getCommonBounds(drawn);
  const [vx1, vy1, vx2, vy2] = getVisibleSceneBounds(session.api.getAppState());
  // keep clear of the toolbar strip at the top
  const margin = 80 / session.api.getAppState().zoom.value;
  if (ax1 >= vx1 && ax2 <= vx2 && ay1 >= vy1 + margin && ay2 <= vy2) {
    return;
  }
  session.api.setViewport({
    target: live(session).filter(hasGeometry),
    fit: "scale-down",
    animation: true,
  });
};

// ---------------------------------------------------------------------------
// moving, frames, overlaps
// ---------------------------------------------------------------------------

/**
 * Moves elements by dx, dy: a frame takes what's in it, a shape its label,
 * arrows bound at both ends to what moves go along, and arrows bound at one
 * end are rerouted. Returns everything that moved.
 */
const moveInDraft = (draft: Draft, ids: string[], dx: number, dy: number) => {
  const moving = new Map<string, ExcalidrawElement>();
  const add = (el: ExcalidrawElement | undefined) => {
    if (!el || el.isDeleted || moving.has(el.id)) {
      return;
    }
    moving.set(el.id, el);
    if (isFrameLikeElement(el)) {
      for (const child of draft.elements) {
        if (child.frameId === el.id) {
          add(child);
        }
      }
    }
    for (const ref of el.boundElements ?? []) {
      if (ref.type === "text") {
        add(draft.byId.get(ref.id));
      }
    }
  };
  ids.forEach((id) => add(alive(draft, id)));
  for (const el of draft.elements) {
    if (!isArrowElement(el) || el.isDeleted || moving.has(el.id)) {
      continue;
    }
    const ends = [el.startBinding?.elementId, el.endBinding?.elementId].filter(
      Boolean,
    ) as string[];
    if (ends.length && ends.every((id) => moving.has(id))) {
      add(el);
    }
  }
  const moved = [...moving.values()];
  for (const el of moved) {
    mutate(draft, el, { x: el.x + dx, y: el.y + dy });
  }
  for (const el of moved) {
    if (isBindableElement(el)) {
      updateBoundElements(el as NonDeletedExcalidrawElement, draft.scene, {
        simultaneouslyUpdated: moved as NonDeletedExcalidrawElement[],
      });
    }
  }
  updateFrameMembership(
    draft,
    moved.filter(
      (el) =>
        !isFrameLikeElement(el) &&
        !isLabel(el) &&
        !(el.frameId && moving.has(el.frameId)),
    ),
  );
  return moved;
};

/**
 * As when dragging in the app: an element moved wholly out of its frame
 * leaves it, and one moved wholly inside a frame joins it.
 */
const updateFrameMembership = (
  draft: Draft,
  elements: readonly ExcalidrawElement[],
) => {
  const elementsMap = map(draft);
  const frames = draft.elements.filter(
    (el) => isFrameLikeElement(el) && !el.isDeleted && hasGeometry(el),
  ) as ExcalidrawFrameLikeElement[];
  for (const el of elements) {
    if (el.isDeleted || !hasGeometry(el)) {
      continue;
    }
    const bounds = getElementBounds(el, elementsMap);
    const current = el.frameId ? alive(draft, el.frameId) : undefined;
    if (current && intersects(toBounds(current), bounds)) {
      continue;
    }
    const target = frames.find((frame) => contains(toBounds(frame), bounds));
    if (target) {
      putInFrame(draft, target, [el]);
    } else if (current) {
      takeOutOfFrame(draft, el);
    }
  }
};

/** puts elements (with their labels and the arrows between them) in a frame */
const putInFrame = (
  draft: Draft,
  frame: ExcalidrawFrameLikeElement,
  elements: ExcalidrawElement[],
) => {
  const ids = new Set(elements.map((el) => el.id));
  const withArrows = [...elements];
  for (const el of draft.elements) {
    if (!isArrowElement(el) || el.isDeleted || ids.has(el.id)) {
      continue;
    }
    const ends = [el.startBinding?.elementId, el.endBinding?.elementId].filter(
      Boolean,
    ) as string[];
    if (ends.length && ends.every((id) => ids.has(id))) {
      withArrows.push(el);
    }
  }
  draft.elements = [
    ...addElementsToFrame(draft.elements, withArrows, frame),
  ] as ExcalidrawElement[];
  resync(draft);
};

const takeOutOfFrame = (draft: Draft, el: ExcalidrawElement) => {
  for (const item of [el, getBoundTextElement(el, map(draft))]) {
    if (item?.frameId) {
      mutate(draft, item, { frameId: null });
    }
  }
};

/** sizes a frame to what's in it; with `grow`, only ever larger */
const fitFrame = (
  draft: Draft,
  frame: ExcalidrawElement,
  { grow = false, padding = FRAME_PADDING } = {},
) => {
  const children = draft.elements.filter(
    (el) => el.frameId === frame.id && !el.isDeleted && hasGeometry(el),
  );
  if (!children.length) {
    return false;
  }
  let [x1, y1, x2, y2] = getCommonBounds(children);
  x1 -= padding;
  y1 -= padding;
  x2 += padding;
  y2 += padding;
  if (grow && hasGeometry(frame)) {
    x1 = Math.min(x1, frame.x);
    y1 = Math.min(y1, frame.y);
    x2 = Math.max(x2, frame.x + frame.width);
    y2 = Math.max(y2, frame.y + frame.height);
  }
  mutate(draft, frame, { x: x1, y: y1, width: x2 - x1, height: y2 - y1 });
  return true;
};

/**
 * Elements the given ones now overlap, among the rest of the scene. A frame
 * is compared with other frames and loose elements, not with what's in
 * other frames (its frame stands for those).
 */
const findOverlaps = (
  draft: Draft,
  subjects: readonly ExcalidrawElement[],
  exclude: Set<string>,
) => {
  const elementsMap = map(draft);
  const solid = (el: ExcalidrawElement) =>
    !el.isDeleted && !isLabel(el) && !isLinearElement(el) && hasGeometry(el);
  const others = draft.elements
    .filter((el) => solid(el) && !exclude.has(el.id))
    .map((el) => ({ el, bounds: getElementBounds(el, elementsMap) }));
  const out: object[] = [];
  let more = 0;
  for (const subject of subjects) {
    if (!solid(subject)) {
      continue;
    }
    const sb = getElementBounds(subject, elementsMap);
    const hits = others.filter(({ el, bounds }) => {
      if (el.id === subject.id) {
        return false;
      }
      if (isFrameLikeElement(el) && subject.frameId === el.id) {
        return false;
      }
      if (isFrameLikeElement(subject) && el.frameId) {
        return false;
      }
      return intersects(sb, bounds);
    });
    if (!hits.length) {
      continue;
    }
    if (out.length >= 30) {
      more++;
      continue;
    }
    out.push({
      id: subject.id,
      overlaps: hits.slice(0, 8).map(({ el, bounds }) => {
        const text = textOf(el, draft.byId);
        return {
          id: el.id,
          type: el.type,
          ...(text ? { text: clip(text.replace(/\s+/g, " ")) } : {}),
          relation: contains(bounds, sb)
            ? "inside it"
            : contains(sb, bounds)
            ? "covers it"
            : "overlaps",
        };
      }),
      ...(hits.length > 8 ? { andMore: hits.length - 8 } : {}),
    });
  }
  if (more) {
    out.push({ andMoreElements: more });
  }
  return out;
};

/** the font most of the scene's text uses, so new text matches it */
const sceneFont = (draft: Draft) => {
  const counts = new Map<number, number>();
  for (const el of draft.elements) {
    if (el.type === "text" && !el.isDeleted) {
      counts.set(el.fontFamily, (counts.get(el.fontFamily) ?? 0) + 1);
    }
  }
  let best: number = DEFAULT_FONT_FAMILY;
  let most = 0;
  for (const [font, n] of counts) {
    if (n > most) {
      best = font;
      most = n;
    }
  }
  return best;
};

// ---------------------------------------------------------------------------
// skeletons → elements
// ---------------------------------------------------------------------------

const BINDABLE = new Set(["rectangle", "ellipse", "diamond", "stickynote"]);

type Box = { x: number; y: number; width: number; height: number };

/** where the ray from a box's centre towards `toward` leaves the box */
const edgePoint = (box: Box, toward: { x: number; y: number }, gap: number) => {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (!dx && !dy) {
    return { x: cx, y: cy };
  }
  const t = Math.min(
    dx ? box.width / 2 / Math.abs(dx) : Infinity,
    dy ? box.height / 2 / Math.abs(dy) : Infinity,
  );
  const len = Math.hypot(dx, dy);
  return {
    x: cx + dx * t + (dx / len) * gap,
    y: cy + dy * t + (dy / len) * gap,
  };
};

/**
 * The skeleton converter binds arrows but keeps the geometry it's given, so
 * an arrow that only names its start and end shapes would point nowhere (an
 * elbowed one would have no position at all). Start those edge to edge, along
 * the line between centres; the converter routes elbowed ones from there.
 */
const routeArrows = (skeletons: any[], scene: Map<string, Box>) => {
  const boxes = new Map<string, Box>(scene);
  for (const s of skeletons) {
    if (
      s?.id &&
      s.type !== "arrow" &&
      s.type !== "line" &&
      isNum(s.x) &&
      isNum(s.y)
    ) {
      boxes.set(s.id, {
        x: s.x,
        y: s.y,
        width: s.width ?? 100,
        height: s.height ?? 100,
      });
    }
  }
  for (const s of skeletons) {
    if (s?.type !== "arrow" || s.points) {
      continue;
    }
    const from = s.start?.id && boxes.get(s.start.id);
    const to = s.end?.id && boxes.get(s.end.id);
    if (!from || !to) {
      continue;
    }
    const centre = (b: Box) => ({
      x: b.x + b.width / 2,
      y: b.y + b.height / 2,
    });
    const a = edgePoint(from, centre(to), 6);
    const b = edgePoint(to, centre(from), 6);
    s.x = a.x;
    s.y = a.y;
    s.width = Math.abs(b.x - a.x);
    s.height = Math.abs(b.y - a.y);
    s.points = [
      [0, 0],
      [b.x - a.x, b.y - a.y],
    ];
  }
  for (const s of skeletons) {
    if (
      (s?.type === "arrow" || s?.type === "line") &&
      !(isNum(s.x) && isNum(s.y))
    ) {
      throw new Error(
        `${[s.type, s.id]
          .filter(Boolean)
          .join(
            " ",
          )} has no position: give x, y and points, or (for an arrow) start and end ids of shapes that exist`,
      );
    }
  }
};

/**
 * Converts skeletons to elements and adds them to the draft. Arrows may bind
 * to elements already in the scene: those are stood in for by placeholder
 * copies during conversion, then the originals get the new arrow bindings.
 */
const convertIntoDraft = (draft: Draft, skeletons: any[]) => {
  const scene = new Map(
    draft.elements.filter((el) => !el.isDeleted).map((el) => [el.id, el]),
  );
  const batchIds = new Set(skeletons.map((s) => s?.id).filter(Boolean));
  const placeholders = new Map<string, ExcalidrawElement>();

  for (const s of skeletons) {
    if (s?.type !== "arrow") {
      continue;
    }
    for (const end of [s.start, s.end]) {
      const id = end?.id;
      if (id && !batchIds.has(id) && scene.has(id) && !placeholders.has(id)) {
        const el = scene.get(id)!;
        if (!BINDABLE.has(el.type)) {
          throw new Error(
            `Arrows can bind to rectangles, ellipses, diamonds and sticky notes; ${id} is a ${el.type}.`,
          );
        }
        placeholders.set(id, el);
      }
    }
  }

  routeArrows(skeletons, scene);

  const standIns = [...placeholders.values()].map((el) => ({
    type: el.type === "stickynote" ? "rectangle" : el.type,
    id: el.id,
    x: el.x,
    y: el.y,
    width: el.width,
    height: el.height,
    angle: el.angle,
  }));

  const converted = convertToExcalidrawElements(
    [...standIns, ...skeletons] as ExcalidrawElementSkeleton[],
    { regenerateIds: false },
  ) as ExcalidrawElement[];

  const added = converted.filter((el) => !placeholders.has(el.id));
  for (const copy of converted) {
    const original = placeholders.get(copy.id);
    if (!original) {
      continue;
    }
    const arrows = (copy.boundElements ?? []).filter((b) => b.type === "arrow");
    mutate(draft, original, {
      boundElements: [...(original.boundElements ?? []), ...arrows],
    });
  }
  draftAdd(draft, added);
  return added;
};

const LABEL_STYLE_KEYS = [
  "fontSize",
  "fontFamily",
  "textAlign",
  "verticalAlign",
  "strokeColor",
] as const;

/**
 * Fills in what the converter would get wrong or leave out: label ink (it
 * would take the shape's border colour), label padding (kept on the shape),
 * the scene's font, ids for everything.
 */
const prepareSkeleton = (s: any, font: number) => {
  s.id = typeof s.id === "string" && s.id ? s.id : randomId();
  if (s.type === "text" && s.fontFamily === undefined) {
    s.fontFamily = font;
  }
  if (s.label && typeof s.label === "object") {
    const label = { ...s.label };
    if (label.fontFamily === undefined) {
      label.fontFamily = font;
    }
    if (label.strokeColor === undefined && s.type !== "stickynote") {
      label.strokeColor = INK;
    }
    if (label.padding !== undefined) {
      if (!isNum(label.padding) || label.padding < 0) {
        throw new Error(`label.padding of ${s.id} must be a number ≥ 0`);
      }
      s.customData = { ...s.customData, labelPadding: label.padding };
      delete label.padding;
    }
    s.label = label;
  }
};

/** wraps free text at the width it was given */
const wrapTextAtWidth = (
  draft: Draft,
  el: ExcalidrawElement,
  width: number,
) => {
  if (el.type !== "text" || el.containerId) {
    return;
  }
  mutate(draft, el, { autoResize: false, width });
  redrawTextBoundingBox(el, null, draft.scene);
};

// ---------------------------------------------------------------------------
// screenshots
// ---------------------------------------------------------------------------

const screenshot = async (
  session: EditorSession,
  opts: {
    frameId?: string;
    ids?: string[];
    area?: Area;
    view?: boolean;
    scale?: number;
    maxSize?: number;
  },
): Promise<Content[]> => {
  const everything = live(session);
  const all = everything.filter(hasGeometry);
  const skipped = everything.length - all.length;
  const byId = new Map(all.map((el) => [el.id, el]));
  let elements = all;
  let exportingFrame = null as any;
  let region: Area | null = null;

  if (opts.frameId) {
    exportingFrame = byId.get(opts.frameId);
    if (!exportingFrame || !isFrameLikeElement(exportingFrame)) {
      throw new Error(`No frame ${opts.frameId}`);
    }
  } else if (opts.ids?.length) {
    const ids = new Set(opts.ids);
    // a frame comes with what's in it
    for (const id of opts.ids) {
      const el = byId.get(id);
      if (el && isFrameLikeElement(el)) {
        all.forEach((child) => child.frameId === id && ids.add(child.id));
      }
    }
    elements = all.filter(
      (el) =>
        ids.has(el.id) ||
        (el.type === "text" && el.containerId && ids.has(el.containerId)),
    );
  } else if (opts.area || opts.view) {
    region = opts.area
      ? parseArea(opts.area)
      : (() => {
          const [x1, y1, x2, y2] = getVisibleSceneBounds(
            session.api.getAppState(),
          );
          return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
        })();
    const rb = toBounds(region);
    const elementsMap = new Map(all.map((el) => [el.id, el])) as ElementsMap;
    const inside = new Set(
      all
        .filter((el) => intersects(getElementBounds(el, elementsMap), rb))
        .map((el) => el.id),
    );
    // frames clip what's in them, so they come along
    for (const id of [...inside]) {
      const frameId = byId.get(id)?.frameId;
      if (frameId) {
        inside.add(frameId);
      }
    }
    elements = all.filter(
      (el) =>
        inside.has(el.id) ||
        (el.type === "text" && el.containerId && inside.has(el.containerId)),
    );
  }

  const note = skipped
    ? ` Skipped ${skipped} element(s) with no valid position or size (get_scene lists them as broken).`
    : "";
  if (!elements.length) {
    return [
      {
        type: "text",
        text: (region ? "Nothing in that area." : "Nothing to render.") + note,
      },
    ];
  }

  const maxSize = Math.min(Math.max(opts.maxSize ?? 1200, 200), 2000);
  let usedScale = 1;
  const scaleFor = (width: number, height: number) => {
    usedScale = Math.min(
      isNum(opts.scale) && opts.scale > 0 ? opts.scale : 1,
      maxSize / Math.max(width, height),
    );
    return usedScale;
  };
  const appState = session.api.getAppState();
  const blob = await exportScene({
    type: "png",
    data: { elements, appState, files: session.api.getFiles() },
    config: {
      exportingFrame,
      theme: appState.theme === THEME.DARK ? THEME.DARK : THEME.LIGHT,
      scale: scaleFor,
      ...(region
        ? {
            x: region.x,
            y: region.y,
            width: region.width,
            height: region.height,
            fit: "none" as const,
            padding: 0,
          }
        : { padding: 20 }),
    },
  });
  const dataURL = await getDataURL(blob);
  const [minX, minY, maxX, maxY] = region
    ? toBounds(region)
    : getCommonBounds(exportingFrame ? [exportingFrame] : elements);
  return [
    { type: "image", data: dataURL.split(",")[1], mimeType: "image/png" },
    {
      type: "text",
      text: `Rendered ${elements.length} elements; ${
        region ? "area" : "bounds"
      } x ${round(minX)}..${round(maxX)}, y ${round(minY)}..${round(
        maxY,
      )} at scale ${round(usedScale * 100) / 100}.${note}`,
    },
  ];
};

const SKELETON_DOC = `Each element is an Excalidraw element skeleton:
- Shapes: {"type":"rectangle"|"ellipse"|"diamond","x","y","width","height", "label"?, "id"?}
- Sticky note: {"type":"stickynote","x","y","width"?,"height"?,"label":{"text":"..."}}
- Label (shapes, sticky notes, arrows): {"text", "fontSize"?, "fontFamily"?, "textAlign"?: "left"|"center"|"right", "verticalAlign"?: "top"|"middle"|"bottom", "strokeColor"? (text colour; default the standard ink, readable in light and dark theme), "padding"? (px between border and text, default 5; shapes only)}
- Text: {"type":"text","x","y","text","fontSize"? (16 small, 20 default, 28 large, 36 xl), "width"? (wraps the text at this width), "textAlign"?}
- Arrow: {"type":"arrow","x","y","width"?,"height"?, "start":{"id":"<element id>"}?, "end":{"id":"<element id>"}?, "label"?, "endArrowhead":"arrow"|"triangle"|"dot"|null?, "elbowed"?: true}
  start/end may reference ids created in the same call or existing scene elements (rectangle/ellipse/diamond/stickynote). With both set, leave out x/y/points: the arrow is routed edge to edge automatically (elbowed ones with right angles).
  Without bindings, give x,y and "points":[[0,0],[dx,dy],...] relative to x,y.
- Line: {"type":"line","x","y","points":[[0,0],[dx,dy],...]}
- Frame (a slide or board): {"type":"frame","name"?,"children":["<ids>"], "x"?,"y"?,"width"?,"height"?} — children may be created in the same call or already exist (they move into the frame). Without a size it's fitted around its children.
Common style props: strokeColor, backgroundColor, fillStyle ("solid"|"hachure"|"cross-hatch"), strokeWidth (1|2|4), strokeStyle ("solid"|"dashed"|"dotted"), roughness (0 architect, 1 artist, 2 cartoonist), roundness ({"type":3} for rounded corners), opacity (0-100), fontFamily (5 hand-drawn, 6 normal, 8 code; default: the font most text in the scene uses).
Colours: get_scene reports the theme. Strokes like "#1971c2", "#2f9e44", "#e8590c", "#9c36b5", "#e03131" read well in both themes. Pastel fills ("#a5d8ff", "#b2f2bb", "#ffec99", "#ffc9c9", "#d0bfff") suit the light theme only: in the dark theme they turn dark and muddy, so use a coloured stroke with backgroundColor "transparent" instead.
Give elements your own short ids (e.g. "api", "db") so arrows and frames can reference them.
The result lists what the new elements overlap among existing ones, so check it.`;

/** props update_elements sets directly on any element */
const UPDATABLE = new Set([
  "width",
  "height",
  "angle",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "roundness",
  "opacity",
  "locked",
  "link",
  "name",
]);

/** text props: on a text element they apply to it, on a shape to its label */
const TEXT_KEYS = new Set([
  "fontSize",
  "fontFamily",
  "textAlign",
  "verticalAlign",
]);

const tools: Tool[] = [
  {
    name: "list_scenes",
    description:
      "List the scenes (drawings) in the Canvas workspace, newest first, with their collection and which one is open.",
    inputSchema: obj({
      query: { type: "string", description: "filter by name (optional)" },
    }),
    async run({ query }) {
      const { scenes, collections } = getIndex();
      const open = getSession()?.sceneId;
      const q = (query || "").toLowerCase();
      return [...scenes]
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .filter((s) => !q || s.name.toLowerCase().includes(q))
        .map((s) => ({
          id: s.id,
          name: s.name,
          collection:
            collections.find((c) => c.id === s.collectionId)?.name ?? null,
          updatedAt: new Date(s.updatedAt).toISOString(),
          open: s.id === open,
        }));
    },
  },
  {
    name: "open_scene",
    description: "Open a scene in the editor (by id from list_scenes).",
    inputSchema: obj({ id: { type: "string" } }, ["id"]),
    async run({ id }) {
      if (!getSceneMeta(id)) {
        throw new Error(`No scene ${id}`);
      }
      navigate({ view: "scene", id });
      await waitForSession(id);
      return `Opened “${getSceneMeta(id)?.name}”.`;
    },
  },
  {
    name: "create_scene",
    description: "Create a new empty scene and open it.",
    inputSchema: obj(
      {
        name: { type: "string" },
        collection: {
          type: "string",
          description: "name of an existing collection (optional)",
        },
      },
      ["name"],
    ),
    async run({ name, collection }) {
      const collectionId = collection
        ? getIndex().collections.find(
            (c) => c.name.toLowerCase() === String(collection).toLowerCase(),
          )?.id ?? null
        : null;
      const meta = await createScene({ name, collectionId });
      navigate({ view: "scene", id: meta.id });
      await waitForSession(meta.id);
      return { id: meta.id, name: meta.name };
    },
  },
  {
    name: "rename_scene",
    description: "Rename the open scene.",
    inputSchema: obj({ name: { type: "string" } }, ["name"]),
    async run({ name }) {
      const session = requireSession();
      await renameScene(session.sceneId, name);
      return `Renamed to “${name}”.`;
    },
  },
  {
    name: "get_scene",
    description:
      "Describe the open scene: theme, the user's current view, overall bounds, and its elements (ids, types, positions, sizes, text, labels with their ids, frames, arrow bindings). On a big scene, narrow it: framesOnly for an overview of the boards, frameId for one frame, area for a region, query to find text. Call before editing so you know what's there and where free space is.",
    inputSchema: obj({
      framesOnly: {
        type: "boolean",
        description:
          "list only the frames (with how many elements each holds) and count the loose elements",
      },
      frameId: {
        type: "string",
        description: "only this frame and what's in it",
      },
      area: {
        ...AREA_SCHEMA,
        description: "only elements that intersect this region",
      },
      query: {
        type: "string",
        description:
          "only elements whose text, label or frame name contains this",
      },
    }),
    async run({ framesOnly, frameId, area, query }) {
      const session = requireSession();
      const elements = live(session);
      const byId = new Map(elements.map((el) => [el.id, el]));
      const drawn = elements.filter(hasGeometry);
      const broken = elements.filter((el) => !hasGeometry(el));
      const top = elements.filter((el) => !isLabel(el));
      const childCounts = new Map<string, number>();
      for (const el of top) {
        if (el.frameId) {
          childCounts.set(el.frameId, (childCounts.get(el.frameId) ?? 0) + 1);
        }
      }
      const bounds = drawn.length ? getCommonBounds(drawn) : null;
      const appState = session.api.getAppState();
      const [vx1, vy1, vx2, vy2] = getVisibleSceneBounds(appState);
      const head = {
        scene: getSceneMeta(session.sceneId)?.name,
        theme: appState.theme,
        view: {
          x: round(vx1),
          y: round(vy1),
          width: round(vx2 - vx1),
          height: round(vy2 - vy1),
          zoom: round(appState.zoom.value * 100) / 100,
        },
        bounds: bounds && {
          minX: round(bounds[0]),
          minY: round(bounds[1]),
          maxX: round(bounds[2]),
          maxY: round(bounds[3]),
        },
        count: top.length,
        ...(broken.length
          ? {
              broken: broken.map((el) => el.id),
              brokenNote:
                "these have no valid position or size; delete or update them",
            }
          : {}),
      };

      if (framesOnly) {
        const frames = top.filter((el) => isFrameLikeElement(el));
        return {
          ...head,
          frames: frames.map((el) => describe(el, byId, childCounts)),
          looseElements: top.filter(
            (el) => !el.frameId && !isFrameLikeElement(el),
          ).length,
        };
      }

      let matched = top;
      if (frameId) {
        if (!byId.has(frameId)) {
          throw new Error(`No frame ${frameId}`);
        }
        matched = matched.filter(
          (el) => el.id === frameId || el.frameId === frameId,
        );
      }
      if (area) {
        const rb = toBounds(parseArea(area));
        const elementsMap = byId as unknown as ElementsMap;
        matched = matched.filter(
          (el) =>
            hasGeometry(el) &&
            intersects(getElementBounds(el, elementsMap), rb),
        );
      }
      if (typeof query === "string" && query.trim()) {
        const q = query.trim().toLowerCase();
        matched = matched.filter((el) =>
          textOf(el, byId).toLowerCase().includes(q),
        );
      }
      const filtered = !!(frameId || area || query);
      return {
        ...head,
        ...(filtered ? { matched: matched.length } : {}),
        elements: matched.map((el) => describe(el, byId, childCounts)),
      };
    },
  },
  {
    name: "add_elements",
    description: `Add elements to the open scene. ${SKELETON_DOC}`,
    inputSchema: obj(
      {
        elements: {
          type: "array",
          items: { type: "object" },
          description: "element skeletons",
        },
      },
      ["elements"],
    ),
    async run({ elements }) {
      const session = requireSession();
      if (!Array.isArray(elements) || !elements.length) {
        throw new Error("elements must be a non-empty array");
      }
      const draft = startDraft(session);
      const clash = elements.find((s: any) => s?.id && draft.byId.has(s.id));
      if (clash) {
        throw new Error(
          `id “${clash.id}” is already used in the scene; pick another`,
        );
      }
      const font = sceneFont(draft);
      const skeletons = elements.map((s: any) => structuredClone(s ?? {}));
      skeletons.forEach((s: any) => prepareSkeleton(s, font));

      const frames = skeletons.filter((s: any) => s.type === "frame");
      const rest = skeletons.filter((s: any) => s.type !== "frame");
      const added = rest.length ? convertIntoDraft(draft, rest) : [];

      for (const s of rest) {
        if (s.type === "text" && isNum(s.width) && s.width > 0) {
          wrapTextAtWidth(draft, draft.byId.get(s.id)!, s.width);
        }
      }

      for (const s of frames) {
        const childIds: string[] = Array.isArray(s.children) ? s.children : [];
        const children = childIds.map((id) => {
          const el = alive(draft, id);
          if (!el) {
            throw new Error(`frame ${s.id}: no element ${id}`);
          }
          if (isFrameLikeElement(el)) {
            throw new Error(`frame ${s.id}: ${id} is a frame`);
          }
          return el;
        });
        const sized = [s.x, s.y, s.width, s.height].every(isNum);
        if (!children.length && !sized) {
          throw new Error(
            `frame ${s.id} has no children, so it needs x, y, width and height`,
          );
        }
        const { children: _, type: __, ...props } = s;
        const frame = newFrameElement({
          ...props,
          x: isNum(s.x) ? s.x : 0,
          y: isNum(s.y) ? s.y : 0,
          width: isNum(s.width) ? s.width : 1,
          height: isNum(s.height) ? s.height : 1,
        });
        draftAdd(draft, [frame]);
        added.push(frame);
        if (children.length) {
          putInFrame(draft, frame, children);
          if (!sized) {
            fitFrame(draft, frame);
            const patch: Record<string, number> = {};
            for (const key of ["x", "y", "width", "height"] as const) {
              if (isNum(s[key])) {
                patch[key] = s[key];
              }
            }
            if (Object.keys(patch).length) {
              mutate(draft, frame, patch);
            }
          }
        }
      }

      commit(draft, "add_elements");
      revealIfOffscreen(session, added);
      const addedIds = new Set(added.map((el) => el.id));
      const overlaps = findOverlaps(
        draft,
        added.filter((el) => !(el.frameId && addedIds.has(el.frameId))),
        addedIds,
      );
      return {
        added: added
          .filter((el) => !isLabel(el))
          .map((el) => ({ id: el.id, type: el.type })),
        ...(overlaps.length ? { overlaps } : {}),
      };
    },
  },
  {
    name: "update_elements",
    description: `Change existing elements. Each update is {"id", ...props}. Props: x, y (moves it, like move_elements: a frame with its contents, arrows follow), ${[
      ...UPDATABLE,
    ].join(
      ", ",
    )}; "text" for a text element or a shape's label; fontSize, fontFamily, textAlign, verticalAlign on a text element, or on a shape for its label; "label": {text, fontSize, fontFamily, textAlign, verticalAlign, strokeColor, padding} to restyle a shape's label (strokeColor there is the text colour); "frameId": a frame id to put the element in, or null to take it out; "fit": true on a frame to size it around what's in it. Labels re-wrap and re-centre after any change, and a shape grows if its label no longer fits. Props that can't be applied are listed under ignored.`,
    inputSchema: obj(
      {
        updates: {
          type: "array",
          items: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
        },
      },
      ["updates"],
    ),
    async run({ updates }) {
      const session = requireSession();
      if (!Array.isArray(updates) || !updates.length) {
        throw new Error("updates must be a non-empty array");
      }
      const draft = startDraft(session);
      const missing: string[] = [];
      const ignored: string[] = [];
      const moved: ExcalidrawElement[] = [];

      for (const update of updates as any[]) {
        const { id, text, label, x, y, frameId, fit, ...props } = update ?? {};
        const el = alive(draft, id);
        if (!el) {
          missing.push(String(id));
          continue;
        }
        const isText = el.type === "text";
        const patch: Record<string, unknown> = {};
        const labelPatch: Record<string, unknown> =
          label && typeof label === "object" ? { ...label } : {};
        for (const [key, value] of Object.entries(props)) {
          if (TEXT_KEYS.has(key)) {
            if (isText) {
              patch[key] = value;
            } else if (labelPatch[key] === undefined) {
              labelPatch[key] = value;
            }
          } else if (UPDATABLE.has(key)) {
            patch[key] = value;
          } else {
            ignored.push(`${id}: ${key} (not updatable)`);
          }
        }
        if (isText && label !== undefined) {
          ignored.push(
            `${id}: label (it is a text element; set its props directly)`,
          );
        }
        if (typeof text === "string") {
          if (isText) {
            patch.text = text;
            patch.originalText = text;
          } else {
            labelPatch.text = text;
          }
        }
        if (patch.fontFamily !== undefined) {
          patch.lineHeight = getLineHeight(patch.fontFamily as any);
        }
        if (isText && patch.width !== undefined && !isLabel(el)) {
          patch.autoResize = false;
        }
        if (Object.keys(patch).length) {
          mutate(draft, el, patch);
        }

        // labels: restyle, then re-wrap and re-centre in the shape
        if (isText) {
          if (
            [
              "text",
              "fontSize",
              "fontFamily",
              "width",
              "textAlign",
              "verticalAlign",
            ].some((k) => patch[k] !== undefined)
          ) {
            const container = (el as ExcalidrawTextElement).containerId
              ? alive(draft, (el as ExcalidrawTextElement).containerId)
              : null;
            redrawTextBoundingBox(
              el as ExcalidrawTextElement,
              container ?? null,
              draft.scene,
            );
          }
        } else {
          const { text: newText, padding, ...style } = labelPatch;
          if (padding !== undefined) {
            if (!isNum(padding) || padding < 0) {
              ignored.push(`${id}: label.padding (must be a number ≥ 0)`);
            } else {
              mutate(draft, el, {
                customData: { ...el.customData, labelPadding: padding },
              });
            }
          }
          const boundText = getBoundTextElement(el, map(draft));
          const textPatch: Record<string, unknown> = {};
          if (typeof newText === "string") {
            textPatch.text = newText;
            textPatch.originalText = newText;
          }
          for (const key of LABEL_STYLE_KEYS) {
            if (style[key] !== undefined) {
              textPatch[key] = style[key];
            }
          }
          for (const key of Object.keys(style)) {
            if (!(LABEL_STYLE_KEYS as readonly string[]).includes(key)) {
              ignored.push(`${id}: label.${key}`);
            }
          }
          if (textPatch.fontFamily !== undefined) {
            textPatch.lineHeight = getLineHeight(textPatch.fontFamily as any);
          }
          if (!boundText) {
            if (Object.keys(textPatch).length || padding !== undefined) {
              ignored.push(`${id}: label (it has none)`);
            }
          } else {
            if (Object.keys(textPatch).length) {
              mutate(draft, boundText, textPatch);
            }
            if (
              Object.keys(textPatch).length ||
              padding !== undefined ||
              ["width", "height", "angle"].some((k) => patch[k] !== undefined)
            ) {
              redrawTextBoundingBox(boundText, el, draft.scene);
            }
          }
          if (
            isBindableElement(el) &&
            (patch.width !== undefined || patch.height !== undefined)
          ) {
            updateBoundElements(el as NonDeletedExcalidrawElement, draft.scene);
          }
        }

        if (x !== undefined || y !== undefined) {
          const dx = (isNum(x) ? x : el.x) - el.x;
          const dy = (isNum(y) ? y : el.y) - el.y;
          if (dx || dy) {
            moved.push(...moveInDraft(draft, [el.id], dx, dy));
          }
        }

        if (frameId !== undefined) {
          if (frameId === null) {
            takeOutOfFrame(draft, el);
          } else {
            const frame = alive(draft, frameId);
            if (!frame || !isFrameLikeElement(frame)) {
              ignored.push(`${id}: frameId (no frame ${frameId})`);
            } else if (isFrameLikeElement(el)) {
              ignored.push(`${id}: frameId (frames can't go in frames)`);
            } else {
              putInFrame(draft, frame, [el]);
            }
          }
        }

        if (fit) {
          if (!isFrameLikeElement(el)) {
            ignored.push(`${id}: fit (not a frame)`);
          } else if (!fitFrame(draft, el)) {
            ignored.push(`${id}: fit (the frame is empty)`);
          }
        }
      }

      const updated = commit(draft, "update_elements");
      const movedIds = new Set(moved.map((el) => el.id));
      const overlaps = moved.length
        ? findOverlaps(
            draft,
            moved.filter((el) => !(el.frameId && movedIds.has(el.frameId))),
            movedIds,
          )
        : [];
      return {
        updated,
        ...(missing.length ? { missing } : {}),
        ...(ignored.length ? { ignored } : {}),
        ...(overlaps.length ? { overlaps } : {}),
      };
    },
  },
  {
    name: "move_elements",
    description:
      "Move elements by an offset (dx, dy), or so the top-left of what's named lands at x, y. A frame moves with everything in it, shapes with their labels; arrows between moved elements move along and arrows to elements left behind are rerouted. Reports what the moved elements now overlap.",
    inputSchema: obj(
      {
        ids: { type: "array", items: { type: "string" } },
        dx: { type: "number" },
        dy: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
      },
      ["ids"],
    ),
    async run({ ids, dx, dy, x, y }) {
      const session = requireSession();
      if (!Array.isArray(ids) || !ids.length) {
        throw new Error("ids must be a non-empty array");
      }
      const draft = startDraft(session);
      const missing = ids.filter((id: string) => !alive(draft, id));
      const targets = ids
        .map((id: string) => alive(draft, id))
        .filter(Boolean) as ExcalidrawElement[];
      if (!targets.length) {
        throw new Error(`No elements ${missing.join(", ")}`);
      }
      let ox = isNum(dx) ? dx : 0;
      let oy = isNum(dy) ? dy : 0;
      if (isNum(x) || isNum(y)) {
        const [minX, minY] = getCommonBounds(targets);
        ox = isNum(x) ? x - minX : ox;
        oy = isNum(y) ? y - minY : oy;
      }
      if (!ox && !oy) {
        return "Nothing to move: give dx/dy, or x/y away from where they are.";
      }
      const moved = moveInDraft(
        draft,
        targets.map((el) => el.id),
        ox,
        oy,
      );
      commit(draft, "move_elements");
      const movedIds = new Set(moved.map((el) => el.id));
      const [x1, y1, x2, y2] = getCommonBounds(
        moved.filter((el) => !el.isDeleted),
      );
      const overlaps = findOverlaps(
        draft,
        moved.filter((el) => !(el.frameId && movedIds.has(el.frameId))),
        movedIds,
      );
      return {
        moved: moved.filter((el) => !isLabel(el)).length,
        bounds: [x1, y1, x2, y2].map(round),
        ...(missing.length ? { missing } : {}),
        ...(overlaps.length ? { overlaps } : {}),
      };
    },
  },
  {
    name: "delete_elements",
    description:
      "Delete elements by id. Labels go with their shapes, and a frame takes what's in it unless keepChildren is true (then they stay, outside any frame). Arrows bound to deleted elements stay, unbound.",
    inputSchema: obj(
      {
        ids: { type: "array", items: { type: "string" } },
        keepChildren: { type: "boolean" },
      },
      ["ids"],
    ),
    async run({ ids, keepChildren }) {
      const session = requireSession();
      const draft = startDraft(session);
      const doomed = new Set<string>();
      const missing: string[] = [];
      for (const id of ids as string[]) {
        const el = alive(draft, id);
        if (!el) {
          missing.push(id);
          continue;
        }
        doomed.add(id);
        if (isFrameLikeElement(el)) {
          for (const child of draft.elements) {
            if (child.frameId === id && !child.isDeleted) {
              if (keepChildren) {
                mutate(draft, child, { frameId: null });
              } else {
                doomed.add(child.id);
              }
            }
          }
        }
      }
      for (const el of draft.elements) {
        if (
          el.type === "text" &&
          el.containerId &&
          doomed.has(el.containerId)
        ) {
          doomed.add(el.id);
        }
      }
      for (const el of draft.elements) {
        if (el.isDeleted) {
          continue;
        }
        if (doomed.has(el.id)) {
          mutate(draft, el, { isDeleted: true });
          continue;
        }
        if (isArrowElement(el)) {
          const patch: Record<string, unknown> = {};
          if (el.startBinding && doomed.has(el.startBinding.elementId)) {
            patch.startBinding = null;
          }
          if (el.endBinding && doomed.has(el.endBinding.elementId)) {
            patch.endBinding = null;
          }
          if (Object.keys(patch).length) {
            mutate(draft, el, patch);
          }
        }
        if (el.boundElements?.some((b) => doomed.has(b.id))) {
          mutate(draft, el, {
            boundElements: el.boundElements.filter((b) => !doomed.has(b.id)),
          });
        }
      }
      commit(draft, "delete_elements");
      return {
        deleted: doomed.size,
        ...(missing.length ? { missing } : {}),
      };
    },
  },
  {
    name: "undo",
    description:
      "Undo the last change made with these tools on the open scene (one call = one step; repeat to go further back). Elements the user has changed since are left alone and listed.",
    inputSchema: obj({}),
    async run() {
      const session = requireSession();
      let index = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i].sceneId === session.sceneId) {
          index = i;
          break;
        }
      }
      if (index < 0) {
        return "Nothing to undo.";
      }
      const [entry] = history.splice(index, 1);
      const current = session.api.getSceneElementsIncludingDeleted();
      const restored = new Map<string, ExcalidrawElement>();
      const keptUserChanges: string[] = [];
      for (const el of current) {
        if (!entry.before.has(el.id)) {
          continue;
        }
        if (el.version !== entry.after.get(el.id)) {
          keptUserChanges.push(el.id);
          continue;
        }
        const previous = entry.before.get(el.id);
        restored.set(el.id, {
          ...(previous ?? el),
          ...(previous ? {} : { isDeleted: true }),
          index: el.index,
          version: el.version + 1,
          versionNonce: randomInteger(),
          updated: Date.now(),
        } as ExcalidrawElement);
      }
      session.api.updateScene({
        elements: current.map((el) => restored.get(el.id) ?? el),
        captureUpdate: CaptureUpdateAction.IMMEDIATELY,
      });
      return {
        undid: entry.tool,
        restored: restored.size,
        ...(keptUserChanges.length
          ? {
              keptUserChanges,
              note: "the user changed these since, so they were left as they are",
            }
          : {}),
      };
    },
  },
  {
    name: "clear_canvas",
    description:
      "Remove everything from the open scene (undoable by the user, and with undo).",
    inputSchema: obj({}),
    async run() {
      const session = requireSession();
      const draft = startDraft(session);
      for (const el of draft.elements) {
        if (!el.isDeleted) {
          mutate(draft, el, { isDeleted: true });
        }
      }
      commit(draft, "clear_canvas");
      return "Cleared.";
    },
  },
  {
    name: "add_mermaid",
    description:
      "Add a diagram from a Mermaid definition (flowchart, sequence, class, ER, state, mindmap…), converted to editable Excalidraw elements. Often the quickest way to draw a structured diagram. Placed at x, y, or to the right of the existing content. frame: a name puts it in a new frame of that name, fitted around it; frameId puts it in an existing frame (below what's there unless x, y are given), which grows to fit. fontFamily defaults to the font most of the scene's text uses; scale (e.g. 0.6) or maxWidth shrinks the whole diagram, text included.",
    inputSchema: obj(
      {
        definition: { type: "string" },
        x: { type: "number", description: "left edge (optional)" },
        y: { type: "number", description: "top edge (optional)" },
        frame: {
          type: "string",
          description: "name of a new frame to wrap it in",
        },
        frameId: { type: "string", description: "existing frame to put it in" },
        fontFamily: {
          type: "number",
          description: "5 hand-drawn, 6 normal, 8 code",
        },
        scale: { type: "number" },
        maxWidth: { type: "number", description: "widest it may be, in px" },
      },
      ["definition"],
    ),
    async run({
      definition,
      x,
      y,
      frame,
      frameId,
      fontFamily,
      scale,
      maxWidth,
    }) {
      const session = requireSession();
      const { parseMermaidToExcalidraw } = await import(
        "@excalidraw/mermaid-to-excalidraw"
      );
      const { elements, files } = await parseMermaidToExcalidraw(
        definition,
        MERMAID_TO_EXCALIDRAW_CONFIG,
      );

      const draft = startDraft(session);
      const target = frameId ? alive(draft, frameId) : undefined;
      if (frameId && (!target || !isFrameLikeElement(target))) {
        throw new Error(`No frame ${frameId}`);
      }
      const font = isNum(fontFamily) ? fontFamily : sceneFont(draft);

      const build = (k: number) => {
        const skeletons = (elements as any[]).map((s) => {
          const c = structuredClone(s);
          for (const key of ["x", "y", "width", "height"]) {
            if (isNum(c[key])) {
              c[key] *= k;
            }
          }
          if (Array.isArray(c.points)) {
            c.points = c.points.map(([px, py]: number[]) => [px * k, py * k]);
          }
          if (c.type === "text") {
            c.fontSize = (c.fontSize ?? 20) * k;
            c.fontFamily = font;
          }
          if (c.label) {
            c.label = {
              ...c.label,
              fontSize: (c.label.fontSize ?? 20) * k,
              fontFamily: font,
            };
          }
          return c;
        });
        return convertToExcalidrawElements(skeletons, {
          regenerateIds: true,
        }) as ExcalidrawElement[];
      };

      let k = isNum(scale) && scale > 0 ? scale : 1;
      let converted = build(k);
      if (isNum(maxWidth) && maxWidth > 0) {
        const [x1, , x2] = getCommonBounds(converted);
        if (x2 - x1 > maxWidth) {
          k *= maxWidth / (x2 - x1);
          converted = build(k);
        }
      }

      const drawn = draft.elements.filter(
        (el) => !el.isDeleted && hasGeometry(el),
      );
      let targetX = x;
      let targetY = y;
      if (target && (!isNum(x) || !isNum(y))) {
        const children = drawn.filter((el) => el.frameId === target.id);
        targetX ??= target.x + FRAME_PADDING;
        targetY ??= children.length
          ? getCommonBounds(children)[3] + 40
          : target.y + FRAME_PADDING;
      } else if (!isNum(x) || !isNum(y)) {
        const sceneBounds = drawn.length ? getCommonBounds(drawn) : null;
        targetX ??= sceneBounds ? sceneBounds[2] + 120 : 0;
        targetY ??= sceneBounds ? sceneBounds[1] : 0;
      }
      const [minX, minY] = getCommonBounds(converted);
      converted = converted.map((el) =>
        newElementWith(el, {
          x: el.x - minX + targetX!,
          y: el.y - minY + targetY!,
        }),
      );
      if (files) {
        session.api.addFiles(Object.values(files));
      }
      draftAdd(draft, converted);

      let newFrame: ExcalidrawElement | null = null;
      if (target && isFrameLikeElement(target)) {
        putInFrame(draft, target, converted);
        fitFrame(draft, target, { grow: true });
      } else if (typeof frame === "string" && frame.trim()) {
        newFrame = newFrameElement({
          name: frame.trim(),
          x: 0,
          y: 0,
          width: 1,
          height: 1,
        });
        draftAdd(draft, [newFrame]);
        putInFrame(draft, newFrame as ExcalidrawFrameLikeElement, converted);
        fitFrame(draft, newFrame);
      }

      commit(draft, "add_mermaid");
      revealIfOffscreen(session, converted);
      const added = newFrame ? [...converted, newFrame] : converted;
      const addedIds = new Set(added.map((el) => el.id));
      const overlaps = findOverlaps(
        draft,
        newFrame ? [newFrame] : converted,
        target ? new Set([...addedIds, target.id]) : addedIds,
      );
      const top = converted.filter((el) => !isLabel(el));
      return {
        added: top.length,
        ids: top.slice(0, 200).map((el) => el.id),
        ...(newFrame ? { frameId: newFrame.id } : {}),
        ...(k !== 1 ? { scale: round(k * 100) / 100 } : {}),
        bounds: getCommonBounds(converted).map(round),
        ...(overlaps.length ? { overlaps } : {}),
      };
    },
  },
  {
    name: "screenshot",
    description:
      "Render part of the open scene to a PNG so you can check how it looks. Pick one: frameId (a frame with everything in it), ids (those elements; frames bring their contents), area {x, y, width, height} (everything in that region of the canvas, neighbours included, so overlaps show), or view: true (exactly what the user sees now). With none, the whole scene. scale zooms (1 = 100%, 2 = 200%); the image is shrunk further if its longest side would pass maxSize (default 1200, max 2000). Elements with no valid position are skipped.",
    inputSchema: obj({
      frameId: { type: "string" },
      ids: { type: "array", items: { type: "string" } },
      area: AREA_SCHEMA,
      view: { type: "boolean" },
      scale: { type: "number" },
      maxSize: {
        type: "number",
        description: "longest side in px, default 1200",
      },
    }),
    async run(args) {
      return screenshot(requireSession(), args);
    },
  },
  {
    name: "zoom_to",
    description:
      "Scroll and zoom the user's view to fit elements (all content when ids is omitted).",
    inputSchema: obj({ ids: { type: "array", items: { type: "string" } } }),
    async run({ ids }) {
      const session = requireSession();
      const all = live(session).filter(hasGeometry);
      const target = ids?.length
        ? all.filter((el) => ids.includes(el.id))
        : all;
      if (target.length) {
        session.api.setViewport({
          target,
          fit: "contain",
          animation: true,
        });
      }
      return "Done.";
    },
  },
  {
    name: "list_slides",
    description: "List the open scene's slides (frames) in presentation order.",
    inputSchema: obj({}),
    async run() {
      const session = requireSession();
      return getSlides(session.api, session.getExtras().slides).map(
        (frame, i) => ({
          id: frame.id,
          name: slideName(frame, i),
          x: round(frame.x),
          y: round(frame.y),
          width: round(frame.width),
          height: round(frame.height),
        }),
      );
    },
  },
  {
    name: "set_slide_order",
    description: "Set the presentation order of slides (frame ids).",
    inputSchema: obj({ ids: { type: "array", items: { type: "string" } } }, [
      "ids",
    ]),
    async run({ ids }) {
      const session = requireSession();
      session.setExtras({ slides: ids });
      return "Slide order saved.";
    },
  },
  {
    name: "present",
    description:
      "Start presentation mode in the app from a slide index (0-based), or stop it with stop: true.",
    inputSchema: obj({ from: { type: "number" }, stop: { type: "boolean" } }),
    async run({ from, stop }) {
      if (stop) {
        requireSession().stopPresenting();
        return "Stopped presenting.";
      }
      requireSession().startPresenting(from ?? 0);
      return "Presenting.";
    },
  },
];

// ---------------------------------------------------------------------------
// library: a text catalog (labels, size, shapes) instead of images
// ---------------------------------------------------------------------------

const loadLibrary = async () =>
  ((await libraryAdapter.load({ source: "load" }))?.libraryItems ??
    []) as LibraryItem[];

/** the short texts inside an item, skipping filler paragraphs */
const itemTexts = (item: LibraryItem) =>
  (item.elements as readonly ExcalidrawElement[])
    .filter(
      (el): el is ExcalidrawTextElement => el.type === "text" && !el.isDeleted,
    )
    .map((el) => el.text.replace(/\s+/g, " ").trim())
    .filter((t) => t && t.length <= 40 && !/lorem ipsum/i.test(t));

const itemLabel = (item: LibraryItem) =>
  item.name?.trim() || itemTexts(item).join(" / ") || "unlabeled";

const libraryTools: Tool[] = [
  {
    name: "list_library",
    description:
      "List the user's library items (reusable drawings: icons, server/database shapes, UI parts) as text: id, label, size and the shapes inside. Optional query filters by label.",
    inputSchema: obj({ query: { type: "string" } }),
    async run({ query }) {
      const items = await loadLibrary();
      const q = typeof query === "string" ? query.trim().toLowerCase() : "";
      const lines = items
        .filter((item) => !q || itemLabel(item).toLowerCase().includes(q))
        .map((item) => {
          const live = item.elements.filter((el) => !el.isDeleted);
          const [x1, y1, x2, y2] = getCommonBounds(live);
          const counts = new Map<string, number>();
          for (const el of live) {
            counts.set(el.type, (counts.get(el.type) ?? 0) + 1);
          }
          const shapes = [...counts].map(([t, n]) => `${n} ${t}`).join(", ");
          return `${item.id} | ${itemLabel(item)} | ${Math.round(
            x2 - x1,
          )}×${Math.round(y2 - y1)} | ${shapes}`;
        });
      if (!lines.length) {
        return items.length
          ? `No library items match “${query}”. ${items.length} items in all.`
          : "The library is empty.";
      }
      return `id | label | size | shapes\n${lines.join("\n")}`;
    },
  },
  {
    name: "insert_library_item",
    description:
      'Place a library item on the canvas with its top-left at x,y, as one group. Optional scale (e.g. 0.5–2) and labels: a map from a text in the item to its replacement (e.g. {"Relational DB": "Postgres"}). Returns the new element ids; bind arrows to the returned shape ids.',
    inputSchema: obj(
      {
        id: { type: "string" },
        x: { type: "number" },
        y: { type: "number" },
        scale: { type: "number" },
        labels: { type: "object", additionalProperties: { type: "string" } },
      },
      ["id", "x", "y"],
    ),
    async run({ id, x, y, scale, labels }) {
      const session = requireSession();
      const item = (await loadLibrary()).find((i) => i.id === id);
      if (!item) {
        throw new Error(`No library item “${id}”; call list_library for ids`);
      }
      const source = item.elements.filter((el) => !el.isDeleted);
      const { duplicatedElements } = duplicateElements({
        type: "everything",
        elements: source,
        randomizeSeed: true,
      });
      const [minX, minY] = getCommonBounds(duplicatedElements);
      const k = typeof scale === "number" && scale > 0 ? scale : 1;
      const groupId = Math.random().toString(36).slice(2, 12);
      const needsGroup =
        duplicatedElements.length > 1 &&
        !duplicatedElements.every((el) => el.groupIds.length);
      const replace = (labels ?? {}) as Record<string, string>;
      const placed = duplicatedElements.map((el) => {
        const patch: Record<string, unknown> = {
          x: x + (el.x - minX) * k,
          y: y + (el.y - minY) * k,
          width: el.width * k,
          height: el.height * k,
        };
        if (needsGroup) {
          patch.groupIds = [...el.groupIds, groupId];
        }
        if ("points" in el) {
          patch.points = el.points.map(([px, py]) => [px * k, py * k]);
        }
        if (el.type === "text") {
          patch.fontSize = el.fontSize * k;
          const key = el.text.replace(/\s+/g, " ").trim();
          const next = replace[el.text] ?? replace[key];
          if (typeof next === "string") {
            patch.text = next;
            patch.originalText = next;
          }
        }
        return newElementWith(el, patch as any);
      });
      const draft = startDraft(session);
      draftAdd(draft, placed);
      commit(draft, "insert_library_item");
      revealIfOffscreen(session, placed);
      const placedIds = new Set(placed.map((el) => el.id));
      const overlaps = findOverlaps(draft, placed, placedIds);
      return {
        placed: placed
          .filter((el) => !isLabel(el))
          .map((el) => ({
            id: el.id,
            type: el.type,
            ...(el.type === "text" ? { text: el.text } : {}),
          })),
        ...(overlaps.length ? { overlaps } : {}),
      };
    },
  },
];

tools.push(...libraryTools);

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `Canvas is the user's Excalidraw app on this Mac. Tools act on the scene open in the app, live, while the user watches.
Workflow: get_scene first (to see what's there and find free space), then add_elements / add_mermaid, then screenshot to check the result and fix overlaps or cramped text.
On a big scene, get_scene with framesOnly gives a cheap overview, and frameId / area / query narrow it; screenshot with area (a region, neighbours included) or view (what the user sees) instead of the whole scene.
Adding and moving report what the new elements overlap. Rearrange with move_elements (frames move with their contents) and update_elements (frameId puts elements in a frame); undo reverts your last change.
Layout tips: leave 40–80px between shapes; size boxes to fit labels (~10px per character at fontSize 20, min 140×60); align things on a grid; use color sparingly for grouping.
The user's library (list_library / insert_library_item) holds reusable drawings such as server, database and cloud shapes; it is listed as text, so it's cheap to check.
For presentations, make one frame per slide (e.g. 1280×720, side by side with 100px gaps) and put each slide's content inside it.`;

type RpcRequest = {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: any;
};

const toContent = (result: Content[] | string | object): Content[] => {
  if (typeof result === "string") {
    return [{ type: "text", text: result }];
  }
  if (
    Array.isArray(result) &&
    result.every((c) => c && (c.type === "text" || c.type === "image"))
  ) {
    return result as Content[];
  }
  return [{ type: "text", text: JSON.stringify(result, null, 1) }];
};

const handleOne = async (req: RpcRequest) => {
  const reply = (result: unknown) => ({ jsonrpc: "2.0", id: req.id, result });
  const fail = (code: number, message: string) => ({
    jsonrpc: "2.0",
    id: req.id,
    error: { code, message },
  });

  if (req.id === undefined || req.id === null) {
    return null; // notification
  }

  switch (req.method) {
    case "initialize": {
      const asked = req.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked)
          ? asked
          : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "canvas", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({
        tools: tools.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      });
    case "tools/call": {
      const tool = tools.find((t) => t.name === req.params?.name);
      if (!tool) {
        return fail(-32602, `Unknown tool ${req.params?.name}`);
      }
      try {
        const result = await tool.run(req.params?.arguments ?? {});
        // let the editor settle and persist what the tool changed
        await getSession()?.flush();
        return reply({ content: toContent(result) });
      } catch (error: any) {
        return reply({
          content: [
            { type: "text", text: `Error: ${error?.message || error}` },
          ],
          isError: true,
        });
      }
    }
    default:
      return fail(-32601, `Method not found: ${req.method}`);
  }
};

export const installMCP = () => {
  (window as any).canvasMCP = {
    /** takes and returns JSON text; "" means no response (notifications) */
    async handle(body: string): Promise<string> {
      let parsed: RpcRequest | RpcRequest[];
      try {
        parsed = JSON.parse(body);
      } catch {
        return JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        });
      }
      if (Array.isArray(parsed)) {
        const results = (await Promise.all(parsed.map(handleOne))).filter(
          Boolean,
        );
        return results.length ? JSON.stringify(results) : "";
      }
      const result = await handleOne(parsed);
      return result ? JSON.stringify(result) : "";
    },
  };
};
