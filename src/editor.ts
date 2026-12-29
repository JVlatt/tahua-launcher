// The "Sélections de slices" view: edits the selection presets that the Slice plugins list.
// Changes are saved on demand, and the plugins follow the file while Resolume runs.

import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import {
  parseOutput,
  parseSelections,
  refOf,
  resolve,
  serializeSelections,
  type Output,
  type Screen,
  type Selection,
  type Slice,
  type SliceRef,
} from "./selections";

interface OutputFile {
  name: string;
  path: string;
}

/** The block that picked slices go to: a group of the preset, or slices on their own. */
const SINGLES = -1;
const COLORS = ["#4f8cff", "#ff8a3d", "#35b779", "#e0559a", "#b58cff", "#e2c02f", "#2fc4c9", "#ff5f57"];
const SVG = "http://www.w3.org/2000/svg";

const $ = <T extends Element = HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

let selections: Selection[] = [];
let currentId: string | null = null;
/** The Advanced Output whose presets are listed. Files of the same name are the same one, as for the plugins. */
let file: OutputFile | null = null;
/** Whether the list on the right has a row per slice instead of one per family. */
let flatList = false;
let filter: "all" | "active" | "free" = "all";
let tool: "add" | "remove" | "choose" | "pan" = "add";
let active = SINGLES;
/** The group whose name is being edited. */
let renaming: number | null = null;
/** Keys of the slices chosen with the tool of that name, waiting to be put in a group. */
const chosen = new Set<string>();
/** Which block each selected slice is in, as shown. */
let blocks = new Map<string, number>();
/** Index of the screen on the canvas, or null for all of them. */
let shownScreen: number | null = null;
let undoStack: string[] = [];
let redoStack: string[] = [];
let state: "closed" | "loading" | "open" = "closed";
let showError: (error: unknown) => void = () => {};

/** Parsed Advanced Output files, or why they could not be read. */
const outputs = new Map<string, Output | string>();
const shapes = new Map<string, SVGPathElement>();
let drawn = "";
/** Keys of the slices put out of the way: neither drawn nor clickable, but still in the preset. */
const hidden = new Set<string>();
/** Where the pointer is on the canvas, the slices under it from top to bottom, and which one a click takes. */
let pointer: { clientX: number; clientY: number } | null = null;
let pile: string[] = [];
let depth = 0;
let hoveredKey: string | undefined;
let view = { x: 0, y: 0, width: 1, height: 1 };

const presetsOf = (output: string) => selections.filter((s) => s.output === output);
const current = () => selections.find((s) => s.id === currentId) ?? null;

function currentOutput(): Output | null {
  const output = outputs.get(current()?.path ?? "");
  return output && typeof output !== "string" ? output : null;
}

function visibleScreens(): Screen[] {
  const screens = currentOutput()?.screens ?? [];
  return shownScreen === null ? screens : screens.slice(shownScreen, shownScreen + 1);
}

const visibleSlices = () => visibleScreens().flatMap((s) => s.slices);

/** Which block each selected slice is in, and how many references the output has no slice for. */
function blocksOf(selection: Selection, output: Output): { blocks: Map<string, number>; missing: number } {
  const blocks = new Map<string, number>();
  let missing = 0;
  const add = (refs: SliceRef[], block: number) => {
    for (const ref of refs) {
      const key = resolve(ref, output);
      if (key) blocks.set(key, block);
      else ++missing;
    }
  };
  add(selection.slices, SINGLES);
  selection.groups.forEach((g, i) => add(g.slices, i));
  return { blocks, missing };
}

// --- saving and undoing --------------------------------------------------------------

/** The selections as they are in the file. */
let saved = "[]";
const isUnsaved = () => JSON.stringify(selections) !== saved;

/** Returns whether the selections are saved. */
async function save(): Promise<boolean> {
  // A name being typed counts.
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
  if (!isUnsaved()) return true;
  const saving = JSON.stringify(selections);
  try {
    await invoke<void>("save_selections", { xml: serializeSelections(selections) });
  } catch (error) {
    showError(error);
    return false;
  }
  saved = saving;
  showError(null);
  renderPresets();
  return true;
}

/** Asks what to do with unsaved changes; returns whether the app may close. */
export async function confirmLeave(): Promise<boolean> {
  if (state !== "open") return true;
  if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur();
  if (!isUnsaved()) return true;
  const dialog = $<HTMLDialogElement>("unsaved-dialog");
  if (dialog.open) return false;
  const choice = await new Promise<string>((done) => {
    dialog.returnValue = "";
    dialog.onclose = () => done(dialog.returnValue);
    dialog.showModal();
  });
  return choice === "discard" || (choice === "save" && (await save()));
}

/** Runs a change to the selections, then shows it. */
function edit(change: () => void) {
  const before = JSON.stringify(selections);
  change();
  if (JSON.stringify(selections) !== before) {
    undoStack.push(before);
    if (undoStack.length > 200) undoStack.shift();
    redoStack = [];
  }
  render();
}

function travel(from: string[], to: string[]) {
  const target = from.pop();
  if (target === undefined) return;
  const path = current()?.path;
  to.push(JSON.stringify(selections));
  selections = JSON.parse(target);
  const selection = current();
  // The same preset keeps its active block and its screen.
  if (selection && selection.path === path) render();
  else openPreset(selection ?? presetsOf(file?.name ?? "")[0] ?? selections[0] ?? null);
}

// --- picking slices ------------------------------------------------------------------

/** Puts slices in a block, out of the one they were in; null takes them out of the preset. */
function move(selection: Selection, output: Output, keys: Set<string>, block: number | null) {
  const others = (refs: SliceRef[]) => refs.filter((ref) => !keys.has(resolve(ref, output) ?? ""));
  selection.slices = others(selection.slices);
  for (const group of selection.groups) group.slices = others(group.slices);
  if (block === null) return;
  const refs = block === SINGLES ? selection.slices : selection.groups[block].slices;
  for (const screen of output.screens)
    for (const slice of screen.slices) if (keys.has(slice.key)) refs.push(refOf(screen, slice));
}

function assign(keys: Set<string>, block: number | null) {
  const selection = current();
  const output = currentOutput();
  if (selection && output && keys.size) edit(() => move(selection, output, keys, block));
}

/** Makes a group of the chosen slices, if any, and the active one. */
function newGroup() {
  const selection = current();
  const output = currentOutput();
  if (!selection) return;
  edit(() => {
    selection.groups.push({ name: freeName("Groupe", selection.groups.map((g) => g.name)), slices: [] });
    active = selection.groups.length - 1;
    if (output && chosen.size) move(selection, output, chosen, active);
    chosen.clear();
  });
}

function sendChosen(block: number | null) {
  const keys = new Set(chosen);
  chosen.clear();
  assign(keys, block);
}

function choose(keys: string[], add: (key: string) => boolean) {
  for (const key of keys) {
    if (add(key)) chosen.add(key);
    else chosen.delete(key);
  }
  renderPicks();
}

/** Adds slices to the active block or, when it has them all, takes them out. */
function toggle(slices: Slice[]) {
  const selection = current();
  const output = currentOutput();
  if (!selection || !output) return;
  const all = slices.every((s) => blocks.get(s.key) === active);
  assign(new Set(slices.map((s) => s.key)), all ? null : active);
}

// --- presets and files ---------------------------------------------------------------

function freeName(base: string, taken: string[]): string {
  let n = 1;
  while (taken.includes(`${base} ${n}`)) ++n;
  return `${base} ${n}`;
}

async function pickOutput(): Promise<OutputFile | null> {
  const known = await invoke<OutputFile[]>("list_outputs").catch(() => [] as OutputFile[]);
  for (const s of selections)
    if (!known.some((o) => o.path === s.path)) known.push({ name: s.output, path: s.path });
  const dialog = $<HTMLDialogElement>("output-dialog");
  return new Promise((done) => {
    const finish = (file: OutputFile | null) => {
      dialog.onclose = null;
      dialog.close();
      done(file);
    };
    $("output-list").replaceChildren(
      ...known.map((file) => {
        const button = element("button", { className: "row", type: "button", title: file.path }, file.name);
        button.onclick = () => finish(file);
        return element("li", {}, button);
      }),
    );
    $("output-browse").onclick = async () => {
      const path = await open({ filters: [{ name: "Advanced Output", extensions: ["xml"] }] }).catch(showError);
      if (typeof path === "string") finish({ name: path.split(/[\\/]/).pop()!, path });
    };
    $("output-cancel").onclick = () => finish(null);
    dialog.onclose = () => done(null); // Escape
    dialog.showModal();
  });
}

async function newPreset() {
  const from = file ?? (await pickOutput());
  if (!from) return;
  file = from;
  edit(() => {
    const name = freeName("Preset", presetsOf(from.name).map((s) => s.name));
    const id = crypto.randomUUID();
    selections.push({ id, name, output: from.name, path: from.path, slices: [], groups: [] });
    currentId = id;
    active = SINGLES;
  });
  await show();
}

/** Shows a preset and lists those of the same file; null keeps the file, without a preset. */
function openPreset(selection: Selection | null) {
  currentId = selection?.id ?? null;
  if (selection) file = { name: selection.output, path: selection.path };
  return show();
}

function openFile(opened: OutputFile) {
  file = opened;
  return openPreset(presetsOf(opened.name)[0] ?? null);
}

async function changeOutput() {
  const to = await pickOutput();
  const selection = current();
  if (!to || !selection) return;
  edit(() => {
    selection.output = to.name;
    selection.path = to.path;
  });
  outputs.delete(to.path);
  await openPreset(selection);
}

function duplicatePreset() {
  const selection = current();
  if (!selection) return;
  edit(() => {
    const copy: Selection = structuredClone(selection);
    copy.id = crypto.randomUUID();
    copy.name = freeName(selection.name, presetsOf(selection.output).map((s) => s.name));
    selections.splice(selections.indexOf(selection) + 1, 0, copy);
    currentId = copy.id;
  });
}

function deletePreset() {
  const selection = current();
  if (!selection) return;
  const siblings = presetsOf(selection.output);
  const index = siblings.indexOf(selection);
  edit(() => {
    selections.splice(selections.indexOf(selection), 1);
    currentId = null;
  });
  openPreset(siblings[index + 1] ?? siblings[index - 1] ?? null);
}

/** Shows the current preset, reading its Advanced Output first if needed. */
async function show() {
  const selection = current();
  active = SINGLES;
  shownScreen = null;
  renaming = null;
  chosen.clear();
  render();
  if (!selection) return;
  if (!outputs.has(selection.path)) {
    try {
      outputs.set(selection.path, parseOutput(await invoke<string>("read_output", { path: selection.path })));
    } catch (error) {
      outputs.set(selection.path, error instanceof Error ? error.message : String(error));
    }
    if (current()?.path !== selection.path) return;
  }
  const output = currentOutput();
  if (output) {
    // The screen the preset uses, if it is only one; the first one otherwise.
    const used = new Set([...blocksOf(selection, output).blocks.keys()].map((key) => Number(key.split(":")[0])));
    shownScreen = used.size > 1 ? null : ([...used][0] ?? 0);
  }
  render();
}

// --- lists ---------------------------------------------------------------------------

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  properties: Partial<HTMLElementTagNameMap[K]>,
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = Object.assign(document.createElement(tag), properties);
  el.append(...children);
  return el;
}

/** Shows where slices are, over the others. With a target, the others are only what goes with it. */
function highlight(slices: Slice[], target?: string) {
  const canvas = $<SVGSVGElement>("canvas");
  canvas.querySelector(".highlight")?.remove();
  const group = svg("g", { class: "highlight" });
  for (const { key } of slices) {
    const shape = shapes.get(key)?.cloneNode() as SVGPathElement | undefined;
    if (!shape) continue;
    shape.setAttribute("class", hidden.has(key) ? "away" : target === undefined ? "" : key === target ? "target" : "near");
    group.append(shape);
  }
  if (group.childElementCount) canvas.append(group);
}

const colorOf = (block: number) => (block === SINGLES ? "" : COLORS[block % COLORS.length]);
const nameOf = (block: number) => (block === SINGLES ? "Seule" : (current()?.groups[block]?.name ?? ""));

function dotOf(block: number) {
  const dot = element("span", { className: "dot" });
  dot.style.background = colorOf(block);
  return dot;
}

function setHidden(slices: Slice[], hide: boolean) {
  for (const { key } of slices) {
    if (hide) {
      hidden.add(key);
      chosen.delete(key);
    } else hidden.delete(key);
  }
  renderPicks();
}

function eyeOf(name: string, slices: Slice[]) {
  const away = slices.every((s) => hidden.has(s.key));
  const icon = svg("svg", { viewBox: "0 0 16 16", width: "15", height: "15", "aria-hidden": "true" });
  icon.append(svg("path", { d: "M1 8Q8 0 15 8Q8 16 1 8Z" }), svg("circle", { cx: "8", cy: "8", r: "2.2" }));
  if (away) icon.append(svg("path", { d: "M2.5 13.5L13.5 2.5" }));
  const label = away ? "Afficher sur le dessin" : "Masquer sur le dessin";
  const eye = element("button", { className: "on-row eye", type: "button", title: label, ariaLabel: `${label} : ${name}` });
  eye.append(icon);
  eye.onclick = () => {
    setHidden(slices, !away);
    highlight(slices);
  };
  return eye;
}

/** A row with a checkbox that picks slices for the active block, and the blocks they are in. */
function pickRow(name: string, slices: Slice[]) {
  const counts = new Map<number, number>();
  for (const { key } of slices) {
    const block = blocks.get(key);
    if (block !== undefined) counts.set(block, (counts.get(block) ?? 0) + 1);
  }
  const picked = [...counts.values()].reduce((sum, n) => sum + n, 0);
  const box = element("input", { type: "checkbox", ariaLabel: `Mettre ${name} dans le groupe actif` });
  box.checked = counts.get(active) === slices.length;
  box.onchange = () => toggle(slices);
  const where = element("span", { className: "where" });
  const used = [...counts.keys()].sort((a, b) => a - b);
  where.append(...used.slice(0, 4).map(dotOf));
  if (slices.length === 1) where.append(element("span", {}, used.length ? nameOf(used[0]) : "Pas prise"));
  else where.append(element("span", {}, picked === slices.length ? String(picked) : `${picked}/${slices.length}`));
  where.title = [
    ...used.map((block) => `${nameOf(block)} : ${counts.get(block)}`),
    ...(picked < slices.length ? [`Pas prises : ${slices.length - picked}`] : []),
  ].join("\n");
  const row = element("li", {}, box, element("span", { className: "row", title: name, onclick: () => toggle(slices) }, name), eyeOf(name, slices), where);
  row.classList.toggle("away", slices.every((s) => hidden.has(s.key)));
  row.onpointerenter = () => highlight(slices);
  return row;
}

function renderPresets() {
  const inFile = new Map((JSON.parse(saved) as Selection[]).map((s) => [s.id, JSON.stringify(s)]));
  const star = (unsaved: boolean) => (unsaved ? " *" : "");
  const unsaved = isUnsaved();
  $<HTMLButtonElement>("save").disabled = !unsaved;
  $("selections-tab").textContent = `Sélections de slices${star(unsaved)}`;
  const files = [...new Set([...(file ? [file.name] : []), ...selections.map((s) => s.output)])];
  files.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  $("file-list").replaceChildren(
    ...files.map((name) => {
      const count = presetsOf(name).length;
      const label = `${name.replace(/\.xml$/i, "")} · ${count} preset${count > 1 ? "s" : ""}`;
      return element("option", { value: name, selected: name === file?.name }, label);
    }),
  );
  $("file-list").hidden = !files.length;
  const presets = presetsOf(file?.name ?? "");
  $("preset-list").replaceChildren(
    ...presets.map((s) =>
      element(
        "option",
        { value: s.id, selected: s.id === currentId },
        (s.name || "(sans nom)") + star(inFile.get(s.id) !== JSON.stringify(s)),
      ),
    ),
  );
  $("preset-list").hidden = $("preset-menu").hidden = !presets.length;
}

function renderScreens() {
  const screens = currentOutput()?.screens ?? [];
  const option = (name: string, slices: Slice[], index: number | null) =>
    element(
      "option",
      { value: String(index ?? ""), selected: index === shownScreen },
      `${name} · ${slices.filter((s) => blocks.has(s.key)).length}/${slices.length}`,
    );
  $("screen-list").replaceChildren(
    ...(screens.length > 1 ? [option("Tous les screens", screens.flatMap((s) => s.slices), null)] : []),
    ...screens.map((screen, i) => option(screen.name, screen.slices, i)),
  );
}

function activate(block: number) {
  if (active === block || block >= (current()?.groups.length ?? 0)) return;
  active = block;
  render();
}

function blockRow(selection: Selection, block: number): HTMLLIElement {
  const refs = block === SINGLES ? selection.slices : selection.groups[block].slices;
  const row = element("li", { className: block === active ? "current" : "" }, dotOf(block));
  row.onpointerenter = () => highlight(visibleSlices().filter((s) => blocks.get(s.key) === block));
  const count = element("span", { className: "muted" }, String(refs.length));
  const key = (n: number) => element("span", { className: "key", title: `Touche ${n}` }, String(n));
  if (block === SINGLES) {
    row.classList.add("singles");
    const name = element("button", { className: "row", type: "button", onclick: () => activate(block) }, "Slices seules");
    name.title = "Chacune compte pour une pièce";
    row.append(name, count, key(0));
    return row;
  }
  const group = selection.groups[block];
  if (renaming === block) {
    const name = element("input", { type: "text", value: group.name, ariaLabel: "Nom du groupe", spellcheck: false });
    const finish = (value: string) => {
      if (renaming !== block) return;
      renaming = null;
      edit(() => (group.name = value.trim() || group.name));
    };
    name.onblur = () => finish(name.value);
    name.onkeydown = (event) => {
      if (event.key === "Enter") finish(name.value);
      else if (event.key === "Escape") finish(group.name);
    };
    row.append(name);
    return row;
  }
  const rename = () => {
    active = renaming = block;
    render();
    const name = $("block-list").querySelector("input");
    name?.focus();
    name?.select();
  };
  const name = element("button", { className: "row", type: "button", title: group.name, onclick: () => activate(block) }, group.name);
  name.ondblclick = rename;
  const edition = element("button", { className: "on-row", type: "button", title: "Renommer", ariaLabel: `Renommer ${group.name}` }, "✎");
  edition.onclick = rename;
  const remove = element("button", { className: "on-row", type: "button", title: "Dissoudre : ses slices redeviennent seules" }, "×");
  remove.ariaLabel = `Dissoudre ${group.name}`;
  remove.onclick = () =>
    edit(() => {
      selection.slices.push(...group.slices);
      selection.groups.splice(block, 1);
      active = SINGLES;
    });
  row.append(name, edition, remove, count);
  if (block < 9) row.append(key(block + 1));
  return row;
}

const passes = ({ key }: Slice) =>
  filter === "all" || (filter === "free" ? !blocks.has(key) : blocks.get(key) === active);

function renderFamilies() {
  const search = $<HTMLInputElement>("family-search").value.trim().toLowerCase();
  const visible = visibleSlices();
  const free = visible.filter((s) => !blocks.has(s.key)).length;
  for (const button of $("list-mode").querySelectorAll("button"))
    button.classList.toggle("current", (button.dataset.mode === "slices") === flatList);
  for (const button of $("filter").querySelectorAll("button")) {
    button.classList.toggle("current", button.dataset.filter === filter);
    if (button.dataset.filter === "free") button.textContent = `Pas prises · ${free}`;
  }
  const found = visible.filter(
    (s) => passes(s) && (s.family.toLowerCase().includes(search) || s.name.toLowerCase().includes(search)),
  );
  const rows: HTMLLIElement[] = [];
  if (flatList) rows.push(...found.map((s) => pickRow(s.name || "(sans nom)", [s])));
  else {
    const families = new Map<string, Slice[]>();
    for (const slice of found) families.set(slice.family, [...(families.get(slice.family) ?? []), slice]);
    const names = [...families.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    rows.push(...names.map((name) => pickRow(name || "(sans nom)", families.get(name)!)));
  }
  if (rows.length > 1) rows.unshift(pickRow("Tout ce qui est listé", found));
  if (!rows.length && visible.length) {
    const why = search ? "Aucun résultat." : filter === "free" ? "Toutes les slices sont prises." : "Rien dans ce groupe.";
    rows.push(element("li", { className: "none" }, why));
  }
  $("family-list").replaceChildren(...rows);
}

// --- canvas --------------------------------------------------------------------------

function applyView() {
  $<SVGSVGElement>("canvas").setAttribute("viewBox", `${view.x} ${view.y} ${view.width} ${view.height}`);
}

function fitView() {
  const output = currentOutput();
  if (!output) return;
  const margin = output.width * 0.02;
  view = { x: -margin, y: -margin, width: output.width + 2 * margin, height: output.height + 2 * margin };
  applyView();
}

function svg(tag: string, attributes: Record<string, string>): SVGElement {
  const el = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value);
  return el;
}

/** Draws the slices of the visible screens, if they are not already; the biggest go behind the others. */
function drawShapes() {
  const output = currentOutput();
  const wanted = output ? `${current()!.path}\n${shownScreen}` : "";
  if (wanted === drawn) return;
  const sameFile = wanted.split("\n")[0] === drawn.split("\n")[0];
  drawn = wanted;
  shapes.clear();
  if (!sameFile) hidden.clear();
  const canvas = $<SVGSVGElement>("canvas");
  canvas.replaceChildren();
  if (!output) return;
  const area = ({ box }: Slice) => (box.x1 - box.x0) * (box.y1 - box.y0);
  const defs = svg("defs", {});
  canvas.append(defs, svg("rect", { class: "frame", width: String(output.width), height: String(output.height) }));
  for (const slice of visibleSlices().sort((a, b) => area(b) - area(a))) {
    const shape = svg("path", { d: slice.path }) as SVGPathElement;
    shape.dataset.key = slice.key;
    if (slice.clip) {
      const id = `clip-${slice.key.replace(":", "-")}`;
      const clip = svg("clipPath", { id });
      clip.append(svg("path", { d: slice.clip }));
      defs.append(clip);
      shape.setAttribute("clip-path", `url(#${id})`);
    }
    shapes.set(slice.key, shape);
    canvas.append(shape);
  }
  if (!sameFile) fitView();
}

function toCanvas(event: MouseEvent): { x: number; y: number } {
  const canvas = $<SVGSVGElement>("canvas");
  const p = new DOMPoint(event.clientX, event.clientY).matrixTransform(canvas.getScreenCTM()!.inverse());
  return { x: p.x, y: p.y };
}

function zoom(factor: number, at = { x: view.x + view.width / 2, y: view.y + view.height / 2 }) {
  const output = currentOutput();
  if (!output) return;
  const width = Math.min(Math.max(view.width * factor, output.width / 50), output.width * 3);
  const real = width / view.width;
  view = { x: at.x - (at.x - view.x) * real, y: at.y - (at.y - view.y) * real, width, height: view.height * real };
  applyView();
}

/** Finds the slices under the pointer and shows the one a click takes. */
function point() {
  const at = pointer
    ? document
        .elementsFromPoint(pointer.clientX, pointer.clientY)
        .map((el) => (el as SVGElement).dataset?.key)
        .filter((key) => key !== undefined)
    : [];
  if (at.join() !== pile.join()) depth = 0;
  pile = at;
  hover(pile[depth]);
}

/** Lights a slice with its whole group, and names those under the pointer. */
function hover(key: string | undefined) {
  const label = $("hovered");
  if (key !== hoveredKey) {
    hoveredKey = key;
    const block = blocks.get(key ?? "");
    const grouped = block !== undefined && block !== SINGLES;
    highlight(visibleSlices().filter((s) => (grouped ? blocks.get(s.key) === block : s.key === key)), key);
  }
  label.hidden = !key;
  if (!key || !pointer) return;
  // A deep pile is shown around the slice that is lit.
  const first = Math.max(0, depth - 7);
  const names = new Map(visibleSlices().map((s) => [s.key, s.name]));
  label.replaceChildren(
    ...pile.slice(first, first + 8).map((k) => {
      const block = blocks.get(k);
      const state = block === undefined ? "Pas prise" : block === SINGLES ? "Slice seule" : nameOf(block);
      const line = element("div", { className: k === key ? "current" : "" });
      if (block !== undefined) line.append(dotOf(block));
      line.append(element("strong", {}, state), element("span", { className: "muted" }, names.get(k) ?? ""));
      return line;
    }),
  );
  if (pile.length > 1) label.append(element("span", { className: "muted" }, `Tab : celle du dessous (${depth + 1}/${pile.length})`));
  const area = $("canvas").getBoundingClientRect();
  const x = pointer.clientX - area.left;
  const y = pointer.clientY - area.top;
  const above = Math.max(0, y - label.offsetHeight - 10);
  label.style.left = `${Math.max(0, Math.min(x + 14, area.width - label.offsetWidth))}px`;
  label.style.top = `${y + 18 + label.offsetHeight > area.height ? above : y + 18}px`;
}

function setUpCanvas() {
  const canvas = $<SVGSVGElement>("canvas");
  let drag: { from: { x: number; y: number }; key: string | null; pan: boolean; frame: SVGElement | null } | null = null;

  canvas.addEventListener("pointerdown", (event) => {
    if (!currentOutput()) return;
    pointer = event;
    point();
    const key = pile[depth] ?? null;
    pointer = null;
    drag = { from: toCanvas(event), key, pan: event.button !== 0 || tool === "pan", frame: null };
    hover(undefined);
    canvas.setPointerCapture(event.pointerId);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!drag) {
      pointer = event;
      point();
      return;
    }
    const to = toCanvas(event);
    if (drag.pan) {
      view.x += drag.from.x - to.x;
      view.y += drag.from.y - to.y;
      applyView();
      return;
    }
    // A click may tremble by a few pixels.
    const pixel = view.width / canvas.clientWidth;
    if (!drag.frame && Math.hypot(to.x - drag.from.x, to.y - drag.from.y) < 5 * pixel) return;
    if (!drag.frame) canvas.append((drag.frame = svg("rect", { class: "marquee" })));
    drag.frame.setAttribute("x", String(Math.min(drag.from.x, to.x)));
    drag.frame.setAttribute("y", String(Math.min(drag.from.y, to.y)));
    drag.frame.setAttribute("width", String(Math.abs(to.x - drag.from.x)));
    drag.frame.setAttribute("height", String(Math.abs(to.y - drag.from.y)));
  });
  canvas.addEventListener("pointerup", (event) => {
    const done = drag;
    drag = null;
    pointer = event;
    if (!done || done.pan) return;
    if (!done.frame) {
      const slice = visibleSlices().find((s) => s.key === done.key);
      if (!slice) return;
      if (tool === "choose") choose([slice.key], (key) => !chosen.has(key));
      else if (tool === "remove") assign(new Set([slice.key]), null);
      else toggle([slice]);
      return;
    }
    done.frame.remove();
    const to = toCanvas(event);
    const [x0, x1] = [Math.min(done.from.x, to.x), Math.max(done.from.x, to.x)];
    const [y0, y1] = [Math.min(done.from.y, to.y), Math.max(done.from.y, to.y)];
    // A slice is in the frame when its centre is.
    const inside = visibleSlices().filter(({ key, box }) => {
      if (hidden.has(key)) return false;
      const [x, y] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
      return x >= x0 && x <= x1 && y >= y0 && y <= y1;
    });
    const keys = inside.map((s) => s.key);
    if (tool === "choose") choose(keys, () => !event.altKey);
    else assign(new Set(keys), event.altKey || tool === "remove" ? null : active);
  });
  canvas.addEventListener("pointercancel", () => {
    drag?.frame?.remove();
    drag = null;
  });
  canvas.addEventListener("pointerleave", () => {
    pointer = null;
    point();
  });
  canvas.addEventListener("contextmenu", (event) => event.preventDefault());
  canvas.addEventListener("dblclick", (event) => {
    if (!(event.target as SVGElement).dataset.key) fitView();
  });
  canvas.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      zoom(Math.exp(event.deltaY * 0.0015), toCanvas(event));
    },
    { passive: false },
  );
}

// --- view ----------------------------------------------------------------------------

/** What depends on the picked slices and on the active block. */
function renderPicks(): number {
  const selection = current();
  const output = currentOutput();
  const found = selection && output ? blocksOf(selection, output) : null;
  blocks = found?.blocks ?? new Map();
  renderScreens();
  renderFamilies();
  for (const slice of visibleSlices()) {
    const shape = shapes.get(slice.key);
    const block = blocks.get(slice.key);
    const classes = block === undefined ? [] : ["picked"];
    if (hidden.has(slice.key)) classes.push("away");
    if (filter !== "all") classes.push(!passes(slice) ? "dim" : filter === "free" ? "free" : "");
    if (chosen.has(slice.key)) classes.push("chosen");
    shape?.setAttribute("class", classes.join(" "));
    shape?.style.setProperty("--block", block === undefined ? "" : colorOf(block));
  }
  $("show-all").hidden = !hidden.size;
  $("show-all").textContent = `Tout afficher · ${hidden.size} masquée${hidden.size > 1 ? "s" : ""}`;
  hover(undefined);
  if (pointer) point();
  $("chosen-bar").hidden = !chosen.size;
  $("hint").hidden = !!chosen.size;
  $("chosen-count").textContent = `${chosen.size} slice${chosen.size > 1 ? "s choisies" : " choisie"}`;
  $("chosen-to").replaceChildren(
    element("option", { value: "" }, "Envoyer vers…"),
    ...(selection?.groups ?? []).map((group, i) => element("option", { value: String(i) }, group.name)),
    element("option", { value: String(SINGLES) }, "Slices seules"),
  );
  return found?.missing ?? 0;
}

function renderTool() {
  for (const button of $("tools").querySelectorAll("button"))
    button.classList.toggle("current", button.dataset.tool === tool);
  $("canvas").dataset.tool = tool;
}

function render() {
  const selection = current();
  $("selections").classList.toggle("without-preset", !selection);
  $("no-preset").hidden = !!selection || state !== "open";
  $("no-preset-text").textContent = file
    ? `Aucun preset pour ${file.name}.`
    : "Un preset de sélection part d'un fichier Advanced Output de Resolume.";
  renderPresets();
  $<HTMLButtonElement>("undo").disabled = !undoStack.length;
  $<HTMLButtonElement>("redo").disabled = !redoStack.length;
  if (selection) {
    $<HTMLInputElement>("preset-name").value = selection.name;
    if (active >= selection.groups.length) active = SINGLES;
    $("block-list").replaceChildren(
      ...selection.groups.map((_, i) => blockRow(selection, i)),
      blockRow(selection, SINGLES),
    );
  }
  drawShapes();
  const missing = renderPicks();
  const failure = outputs.get(selection?.path ?? "");
  $("missing").textContent =
    typeof failure === "string"
      ? `Fichier illisible : ${failure}`
      : missing
        ? `${missing} slice${missing > 1 ? "s" : ""} du preset absente${missing > 1 ? "s" : ""} de ce fichier`
        : "";
}

function setUp() {
  setUpCanvas();
  $("file-open").onclick = async () => {
    const opened = await pickOutput();
    if (opened) await openFile(opened);
  };
  $("file-list").onchange = () => {
    const name = $<HTMLSelectElement>("file-list").value;
    const preset = presetsOf(name)[0];
    if (preset) openPreset(preset);
  };
  $("preset-list").onchange = () => {
    openPreset(selections.find((s) => s.id === $<HTMLSelectElement>("preset-list").value) ?? null);
  };
  $("screen-list").onchange = () => {
    const value = $<HTMLSelectElement>("screen-list").value;
    shownScreen = value === "" ? null : Number(value);
    chosen.clear();
    render();
  };
  $("tools").onclick = (event) => {
    tool = ((event.target as HTMLElement).dataset.tool as typeof tool) ?? tool;
    if (tool !== "choose" && chosen.size) choose([...chosen], () => false);
    renderTool();
  };
  renderTool();
  $("zoom-in").onclick = () => zoom(0.7);
  $("zoom-out").onclick = () => zoom(1 / 0.7);
  $("zoom-fit").onclick = fitView;
  $("show-all").onclick = () => {
    hidden.clear();
    renderPicks();
  };
  $("filter").onclick = (event) => {
    filter = ((event.target as HTMLElement).dataset.filter as typeof filter) ?? filter;
    renderPicks();
  };
  $("chosen-group").onclick = newGroup;
  $("chosen-to").onchange = () => {
    const value = $<HTMLSelectElement>("chosen-to").value;
    if (value) sendChosen(Number(value));
  };
  $("chosen-remove").onclick = () => sendChosen(null);
  $("chosen-clear").onclick = () => choose([...chosen], () => false);
  const menu = $<HTMLDetailsElement>("preset-menu");
  menu.addEventListener("click", (event) => {
    if (event.target instanceof HTMLButtonElement) menu.open = false;
  });
  window.addEventListener("pointerdown", (event) => {
    if (!menu.contains(event.target as Node)) menu.open = false;
  });
  $("list-mode").onclick = (event) => {
    const mode = (event.target as HTMLElement).dataset.mode;
    if (!mode) return;
    flatList = mode === "slices";
    renderPicks();
  };
  $("preset-new").onclick = newPreset;
  $("preset-first").onclick = newPreset;
  $("preset-duplicate").onclick = duplicatePreset;
  $("preset-delete").onclick = deletePreset;
  $("output-change").onclick = changeOutput;
  $("output-reload").onclick = () => {
    outputs.delete(current()?.path ?? "");
    drawn = "";
    show();
  };
  $("save").onclick = save;
  $("undo").onclick = () => travel(undoStack, redoStack);
  $("redo").onclick = () => travel(redoStack, undoStack);
  $("family-search").oninput = renderPicks;
  $("family-list").onpointerleave = $("block-list").onpointerleave = () => highlight([]);
  const name = $<HTMLInputElement>("preset-name");
  name.onchange = () => {
    const selection = current();
    if (selection) edit(() => (selection.name = name.value.trim() || selection.name));
  };
  $("group-new").onclick = newGroup;
  // While a text is being typed, undoing is the field's own.
  let typing = false;
  window.addEventListener("input", (event) => (typing = (event.target as HTMLInputElement).type !== "checkbox"));
  for (const type of ["change", "focusin", "focusout"]) window.addEventListener(type, () => (typing = false));
  window.addEventListener("keydown", (event) => {
    if ($("selections").hidden || event.altKey) return;
    const key = event.key.toLowerCase();
    if (!(event.ctrlKey || event.metaKey)) {
      const on = event.target as HTMLElement;
      const field = on instanceof HTMLSelectElement || (on instanceof HTMLInputElement && on.type !== "checkbox");
      if (document.querySelector("dialog[open]")) return;
      if (key === "escape") {
        menu.open = false;
        if (chosen.size) choose([...chosen], () => false);
      }
      const text = on instanceof HTMLInputElement && on.type !== "checkbox";
      if (key === "tab" && !text && pointer && pile.length > 1) {
        event.preventDefault();
        depth = (depth + (event.shiftKey ? pile.length - 1 : 1)) % pile.length;
        hover(pile[depth]);
      }
      // By place on the keyboard: an AZERTY one needs Shift to type digits.
      const digit = /^(?:Digit|Numpad)(\d)$/.exec(event.code)?.[1];
      if (digit && !field && !event.shiftKey) activate(Number(digit) - 1);
      return;
    }
    if (key === "s") {
      event.preventDefault();
      save();
      return;
    }
    if (key === "g") {
      event.preventDefault();
      if (chosen.size && !document.querySelector("dialog[open]")) newGroup();
      return;
    }
    if ((typing && event.target instanceof HTMLInputElement) || document.querySelector("dialog[open]")) return;
    if (key === "z" && !event.shiftKey) travel(undoStack, redoStack);
    else if (key === "y" || key === "z") travel(redoStack, undoStack);
    else return;
    event.preventDefault();
  });
}

/** Reads the saved selections the first time. If they are unreadable, nothing can be edited, so nothing is overwritten. */
export async function openEditor(onError: (error: unknown) => void) {
  if (state !== "closed") return;
  state = "loading";
  showError = onError;
  try {
    const xml = await invoke<string | null>("read_selections");
    selections = xml ? parseSelections(xml) : [];
    saved = JSON.stringify(selections);
  } catch (error) {
    state = "closed";
    showError(`Sélections illisibles : ${error instanceof Error ? error.message : error}`);
    return;
  }
  setUp();
  state = "open";
  getCurrentWindow().onCloseRequested(async (event) => {
    if (!(await confirmLeave())) event.preventDefault();
  });
  await openPreset(selections[0] ?? null);
}
