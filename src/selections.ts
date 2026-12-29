// Slice selection presets and the Advanced Output presets they are made from. The selections format, and the
// rule that finds a slice again, are those of common/slices/SliceSelection in tahua-plugins.

export interface SliceRef {
  screen: string;
  screenId: string;
  name: string;
  id: string;
}
export interface Group {
  name: string;
  slices: SliceRef[];
}
export interface Selection {
  id: string;
  name: string;
  /** File name of the Advanced Output preset, and where it is. */
  output: string;
  path: string;
  slices: SliceRef[];
  groups: Group[];
}

type Point = [number, number];

export interface Slice {
  /** Unique in its output. */
  key: string;
  name: string;
  id: string;
  family: string;
  /** SVG path of what is visible, and of what it must be clipped to, if anything. */
  path: string;
  clip: string | null;
  box: { x0: number; y0: number; x1: number; y1: number };
}
export interface Screen {
  name: string;
  id: string;
  slices: Slice[];
}
export interface Output {
  width: number;
  height: number;
  screens: Screen[];
}

// --- selections.xml ------------------------------------------------------------------

function parseXml(text: string): Document {
  const doc = new DOMParser().parseFromString(text, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("XML illisible");
  return doc;
}

const childrenOf = (node: Element | null, tag: string) => [...(node?.children ?? [])].filter((c) => c.tagName === tag);
const childOf = (node: Element | null, tag: string) => childrenOf(node, tag)[0] ?? null;

export function parseSelections(text: string): Selection[] {
  const root = parseXml(text).documentElement;
  if (root.tagName !== "TahuaSlices") throw new Error("ce n'est pas un fichier de sélections Tahua");
  const attribute = (node: Element, name: string) => node.getAttribute(name) ?? "";
  const refs = (node: Element): SliceRef[] =>
    childrenOf(node, "Slice").map((s) => ({
      screen: attribute(s, "screen"),
      screenId: attribute(s, "screenId"),
      name: attribute(s, "name"),
      id: attribute(s, "id"),
    }));
  return childrenOf(root, "Selection").map((node) => ({
    id: attribute(node, "id"),
    name: attribute(node, "name"),
    output: attribute(node, "output"),
    path: attribute(node, "path"),
    slices: refs(node),
    groups: childrenOf(node, "Group").map((g) => ({ name: attribute(g, "name"), slices: refs(g) })),
  }));
}

export function serializeSelections(selections: Selection[]): string {
  const doc = document.implementation.createDocument(null, "TahuaSlices");
  const add = (parent: Element, indent: string, tag: string, attributes: Record<string, string>) => {
    const node = doc.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    parent.append(indent, node);
    return node;
  };
  const addRefs = (parent: Element, indent: string, refs: SliceRef[]) => {
    for (const ref of refs) add(parent, indent, "Slice", { ...ref });
  };
  const root = doc.documentElement;
  root.setAttribute("version", "1");
  for (const s of selections) {
    const node = add(root, "\n  ", "Selection", { id: s.id, name: s.name, output: s.output, path: s.path });
    addRefs(node, "\n    ", s.slices);
    for (const g of s.groups) {
      const group = add(node, "\n    ", "Group", { name: g.name });
      addRefs(group, "\n      ", g.slices);
      if (g.slices.length) group.append("\n    ");
    }
    if (s.slices.length || s.groups.length) node.append("\n  ");
  }
  root.append("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n${new XMLSerializer().serializeToString(doc)}\n`;
}

// --- Advanced Output -----------------------------------------------------------------

/** "METAL_12", "Wing 3" and "EYE-02" give "METAL", "Wing" and "EYE". */
export function familyOf(name: string): string {
  const match = /^(?:(.*[^ _\-.])[ _\-.]+|(.*[^0-9 _\-.]))[0-9]+$/.exec(name);
  return match?.[1] ?? match?.[2] ?? name;
}

function readPoints(node: Element | null): Point[] {
  return childrenOf(node, "v").map((v) => [Number(v.getAttribute("x")), Number(v.getAttribute("y"))]);
}

function paramValue(owner: Element, group: string, name: string): string | null {
  const params = childrenOf(owner, "Params").find((p) => p.getAttribute("name") === group);
  const param = childrenOf(params ?? null, "Param").find((p) => p.getAttribute("name") === name);
  return param?.getAttribute("value") ?? null;
}

const toPath = (ring: Point[]) => `M${ring.map(([x, y]) => `${x},${y}`).join("L")}Z`;

function boxOf(rings: Point[][]) {
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const [x, y] of rings.flat()) {
    box.x0 = Math.min(box.x0, x);
    box.y0 = Math.min(box.y0, y);
    box.x1 = Math.max(box.x1, x);
    box.y1 = Math.max(box.y1, y);
  }
  return box;
}

/** The input shape of a Slice or Polygon, cut by its masks; close enough to be looked at and clicked. */
function readShape(layer: Element): Pick<Slice, "path" | "clip" | "box"> | null {
  const contour = childOf(childOf(layer, "InputContour"), "points");
  const outline = readPoints(contour ?? childOf(layer, "InputRect"));
  if (outline.length < 3) return null;
  const keep: Point[][] = [];
  const cut: Point[][] = [];
  for (const mask of childrenOf(layer, "SliceMask")) {
    if (paramValue(mask, "Input Mask", "Enabled") === "0") continue;
    // Resolume's default, inverted, keeps what is inside the mask.
    const rings = paramValue(mask, "Input Mask", "Invert") === "0" ? cut : keep;
    for (const c of childrenOf(childOf(childOf(mask, "ShapeObject"), "Shape"), "Contour")) {
      const points = readPoints(childOf(c, "points"));
      if (points.length >= 3) rings.push(points);
    }
  }
  const shape = keep.length ? keep : [outline];
  const box = boxOf(shape);
  const limits = boxOf([outline]);
  const inside = box.x0 >= limits.x0 && box.y0 >= limits.y0 && box.x1 <= limits.x1 && box.y1 <= limits.y1;
  return {
    path: [...shape, ...cut].map(toPath).join(""),
    clip: (inside && !contour && !cut.length) || (!keep.length && !cut.length) ? null : toPath(outline),
    box: {
      x0: Math.max(box.x0, limits.x0),
      y0: Math.max(box.y0, limits.y0),
      x1: Math.min(box.x1, limits.x1),
      y1: Math.min(box.y1, limits.y1),
    },
  };
}

export function parseOutput(text: string): Output {
  const setup = childOf(parseXml(text).documentElement, "ScreenSetup");
  const size = childOf(setup, "CurrentCompositionTextureSize");
  const width = Number(size?.getAttribute("width"));
  const height = Number(size?.getAttribute("height"));
  if (!(width > 0 && height > 0)) throw new Error("ce n'est pas un preset Advanced Output");
  const screens = childrenOf(childOf(setup, "screens"), "Screen").map((screen, s) => {
    const slices: Slice[] = [];
    for (const layer of childOf(screen, "layers")?.children ?? []) {
      if (layer.tagName !== "Slice" && layer.tagName !== "Polygon") continue;
      if (paramValue(layer, "Common", "Enabled") === "0") continue;
      const shape = readShape(layer);
      if (!shape) continue;
      const name = paramValue(layer, "Common", "Name") ?? "";
      const id = layer.getAttribute("uniqueId") ?? "";
      slices.push({ key: `${s}:${slices.length}`, name, id, family: familyOf(name), ...shape });
    }
    return { name: screen.getAttribute("name") ?? "", id: screen.getAttribute("uniqueId") ?? "", slices };
  });
  return { width, height, screens };
}

// --- matching ------------------------------------------------------------------------

/** By name first, since ids change when an output is converted again; ids tell homonyms apart and find renamed slices. */
function find<T extends { name: string; id: string }>(items: T[], name: string, id: string): T | undefined {
  const named = items.filter((i) => i.name === name);
  return named.find((i) => id && i.id === id) ?? named[0] ?? items.find((i) => id && i.id === id);
}

/** The key of the slice a reference means, or null when the output has none. */
export function resolve(ref: SliceRef, output: Output): string | null {
  const screen = find(output.screens, ref.screen, ref.screenId);
  return (screen && find(screen.slices, ref.name, ref.id)?.key) ?? null;
}

export function refOf(screen: Screen, slice: Slice): SliceRef {
  return { screen: screen.name, screenId: screen.id, name: slice.name, id: slice.id };
}
