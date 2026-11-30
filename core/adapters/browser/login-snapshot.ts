// The snapshot is used only inside the private CDP adapter. Its strings include
// page text and field values, so callers receive neither the data nor parse errors.
const computedStyles = ['visibility', 'opacity', 'content-visibility'];
const fieldValueLimit = 16384;

const nonTextInputTypes = new Set([
  'hidden',
  'date',
  'month',
  'week',
  'time',
  'datetime-local',
  'range',
  'color',
  'checkbox',
  'radio',
  'file',
  'submit',
  'image',
  'reset',
  'button',
]);

function loginInput(type: string, autocomplete: string): boolean {
  if (type === 'password') return true;
  if (nonTextInputTypes.has(type)) return false;
  // Unknown input types default to text. Match the isolated world's login fields.
  const tokens = autocomplete
    .toLowerCase()
    .split(/[\t\n\f\r ]+/)
    .filter(Boolean);
  if (tokens.at(-1) === 'webauthn') tokens.pop();
  const field = tokens.pop();
  if (tokens.at(-1) === 'shipping' || tokens.at(-1) === 'billing') tokens.pop();
  if (tokens.length === 1 && tokens[0].startsWith('section-')) tokens.pop();
  return (
    tokens.length === 0 &&
    (field === 'current-password' || field === 'new-password' || field === 'one-time-code')
  );
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error();
  return value as Record<string, unknown>;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error();
  return value;
}

function index(value: unknown, length: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= length)
    throw new Error();
  return value;
}

function rare(value: unknown, length: number): Map<number, unknown> {
  const data = object(value);
  const indices = array(data.index);
  const values = array(data.value);
  if (indices.length !== values.length || indices.length > length) throw new Error();
  const entries = new Map<number, unknown>();
  let previous = -1;
  for (const [i, raw] of indices.entries()) {
    const node = index(raw, length);
    if (node <= previous) throw new Error();
    entries.set(node, values[i]);
    previous = node;
  }
  return entries;
}

export type ExpectedDocument = {
  url: string;
  parent: string | null;
  backendNodeId: number;
  coveredNodes: Map<number, { parentId: number | null; openHost: boolean }>;
};
type ObservedField = { value: string; kind: 'login' | 'password' | 'code' };

function fieldKind(type: string, autocomplete: string): ObservedField['kind'] {
  if (type === 'password') return 'password';
  // The scanner reads the IDL property, which normalizes ASCII case and space.
  return /^[\t\n\f\r ]*one-time-code[\t\n\f\r ]*$/i.test(autocomplete) ? 'code' : 'login';
}

type Style = {
  visible: boolean;
  transparent: boolean;
  contentVisibility: string;
  box: boolean;
};

function assertSnapshot(
  response: unknown,
  expected: ReadonlyMap<string, ExpectedDocument>,
  rootId: string,
  origin: string,
  remember: (field: ObservedField) => void,
): void {
  const snapshot = object(response);
  const documents = array(snapshot.documents);
  const strings = array(snapshot.strings);
  if (!documents.length || documents.length > 256 || !strings.every((v) => typeof v === 'string'))
    throw new Error();

  function string(value: unknown): string {
    // Blink encodes an empty string as -1, including empty attribute values.
    if (value === -1) return '';
    const entry = strings[index(value, strings.length)];
    if (typeof entry !== 'string') throw new Error();
    return entry;
  }

  const ids = new Set<string>();
  const entries = documents.map((raw) => {
    const document = object(raw);
    const id = string(document.frameId);
    const url = string(document.documentURL);
    if (!id || !url || ids.has(id)) throw new Error();
    ids.add(id);
    return { document, id, url };
  });

  const seen = new Set<string>();
  let totalNodes = 0;
  function verify(i: number, parent: string | null, frameVisible: boolean): void {
    const { document, id, url } = entries[i];
    const match = expected.get(id);
    if (!match || match.url !== url || match.parent !== parent || seen.has(id)) throw new Error();
    seen.add(id);

    const nodes = object(document.nodes);
    const names = array(nodes.nodeName);
    const parents = array(nodes.parentIndex);
    const attributes = array(nodes.attributes);
    const types = array(nodes.nodeType);
    const backendIds = array(nodes.backendNodeId);
    const length = names.length;
    totalNodes += length;
    if (
      !length ||
      totalNodes > 20000 ||
      parents.length !== length ||
      attributes.length !== length ||
      types.length !== length ||
      backendIds.length !== length ||
      backendIds[0] !== match.backendNodeId ||
      parents[0] !== -1 ||
      types[0] !== 9 ||
      string(names[0]) !== '#document'
    )
      throw new Error();

    // Blink emits this column even when empty. Markers describe the containing
    // shadow root of a flattened node. The separate preflight can see empty roots.
    const shadowRoots = rare(nodes.shadowRootType, length);
    for (const value of shadowRoots.values()) {
      if (string(value) !== 'open') throw new Error();
    }
    const inputValues = rare(nodes.inputValue, length);
    const textValues = rare(nodes.textValue, length);
    const nodeValues = array(nodes.nodeValue);
    if (nodeValues.length !== length) throw new Error();
    const children = rare(nodes.contentDocumentIndex, length);
    const layout = object(document.layout);
    const nodeIndex = array(layout.nodeIndex);
    const styles = array(layout.styles);
    const bounds = array(layout.bounds);
    if (
      nodeIndex.length > 40000 ||
      nodeIndex.length !== styles.length ||
      nodeIndex.length !== bounds.length ||
      (frameVisible && nodeIndex[0] !== 0)
    )
      throw new Error();

    const geometry = new Map<number, Style | null>();
    for (const [row, raw] of nodeIndex.entries()) {
      const node = index(raw, length);
      const rect = array(bounds[row]);
      const css = array(styles[row]);
      if (
        rect.length !== 4 ||
        !rect.every((v) => typeof v === 'number' && Number.isFinite(v)) ||
        (rect[2] as number) < 0 ||
        (rect[3] as number) < 0
      )
        throw new Error();
      // Pseudo-elements can have several layout rows. Login controls and frame
      // owners are real elements and have a single row when they generate a box.
      if (geometry.has(node) && (inputValues.has(node) || children.has(node))) throw new Error();
      if (css.length === 0) {
        geometry.set(node, null);
        continue;
      }
      if (css.length !== computedStyles.length) throw new Error();
      const [visibility, opacity, contentVisibility] = css.map(string);
      const alpha = Number(opacity);
      if (
        !['visible', 'hidden', 'collapse'].includes(visibility) ||
        !opacity ||
        !Number.isFinite(alpha) ||
        alpha < 0 ||
        alpha > 1 ||
        !['visible', 'hidden', 'auto'].includes(contentVisibility)
      )
        throw new Error();
      geometry.set(node, {
        visible: visibility === 'visible',
        transparent: alpha === 0,
        contentVisibility,
        box: (rect[2] as number) > 0 && (rect[3] as number) > 0,
      });
    }

    let rootElements = 0;
    const obscuresDescendants: boolean[] = [];
    const unknownDescendantStyle: boolean[] = [];
    const maySkipLayout: boolean[] = [];
    const editable: boolean[] = [];
    const inEditor: boolean[] = [];
    const editorStarts = new Map<number, number>();
    const textEnds: number[] = [];
    const flattened: boolean[] = [];
    const editorText: string[] = [];
    for (const [node, raw] of names.entries()) {
      const name = string(raw);
      const type = types[node];
      if (
        !name ||
        typeof type !== 'number' ||
        !Number.isInteger(type) ||
        type < 1 ||
        type > 12 ||
        (node !== 0 && type === 9)
      )
        throw new Error();
      const ancestor = node === 0 ? -1 : index(parents[node], node);
      if (ancestor === 0 && type === 1) rootElements++;
      const style = geometry.get(node);
      const obscured = ancestor !== -1 && obscuresDescendants[ancestor];
      const unknown = ancestor !== -1 && unknownDescendantStyle[ancestor];
      const autoAncestor = ancestor !== -1 && maySkipLayout[ancestor];
      obscuresDescendants.push(
        obscured || !!style?.transparent || style?.contentVisibility === 'hidden',
      );
      unknownDescendantStyle.push(unknown || (type === 1 && style === null));
      maySkipLayout.push(autoAncestor || style?.contentVisibility === 'auto');

      const attrs = array(attributes[node]);
      if (attrs.length % 2 !== 0 || (type !== 1 && attrs.length)) throw new Error();
      let inputType = '';
      let autocomplete = '';
      let editAttribute: string | undefined;
      const attrNames = new Set<string>();
      for (let attr = 0; attr < attrs.length; attr += 2) {
        const name = string(attrs[attr]);
        const value = string(attrs[attr + 1]);
        if (!name || attrNames.has(name)) throw new Error();
        attrNames.add(name);
        if (name === 'type') inputType = value.toLowerCase();
        if (name === 'autocomplete') autocomplete = value;
        if (name === 'contenteditable') editAttribute = value.toLowerCase();
      }

      const tag = name.toUpperCase();
      const parentEditable = ancestor !== -1 && editable[ancestor];
      const insideEditor = ancestor !== -1 && inEditor[ancestor];
      const inShadow = shadowRoots.has(node);
      const backendId = backendIds[node];
      const parentBackendId = backendIds[ancestor];
      const covered = typeof backendId === 'number' ? match.coveredNodes.get(backendId) : undefined;
      const coveredParent =
        typeof parentBackendId === 'number' ? match.coveredNodes.get(parentBackendId) : undefined;
      const flatBoundary =
        (covered !== undefined && covered.parentId !== parentBackendId) ||
        coveredParent?.openHost === true ||
        (ancestor !== -1 &&
          (inShadow !== shadowRoots.has(ancestor) ||
            string(names[ancestor]).toUpperCase() === 'SLOT'));
      const explicitlyEditable =
        editAttribute === '' || editAttribute === 'true' || editAttribute === 'plaintext-only';
      const editor =
        explicitlyEditable && (!parentEditable || flatBoundary || (inShadow && !covered));
      editable.push(
        explicitlyEditable || (!flatBoundary && editAttribute !== 'false' && parentEditable),
      );
      inEditor.push(insideEditor || editor);
      flattened.push(inShadow || tag === 'SLOT' || flatBoundary || covered?.openHost === true);
      if (editor) editorStarts.set(node, editorText.length);
      if (insideEditor && !inShadow && (type === 3 || type === 4)) {
        const text = string(nodeValues[node]);
        if (text) editorText.push(text);
      }
      textEnds.push(editorText.length);

      function visible(): boolean {
        if (!frameVisible || obscured) return false;
        // checkVisibility can force layout under content-visibility:auto. A
        // missing native box there does not establish that the control is hidden.
        if (style === undefined && !autoAncestor) return false;
        if (!style) throw new Error();
        if (!style.box || !style.visible || style.transparent) return false;
        if (unknown) throw new Error();
        return true;
      }

      const input = type === 1 && tag === 'INPUT';
      const textarea = type === 1 && tag === 'TEXTAREA';
      if (inputValues.has(node)) {
        if (!input) throw new Error();
        const value = string(inputValues.get(node));
        if (loginInput(inputType, autocomplete) && visible()) throw new Error();
        if (!nonTextInputTypes.has(inputType))
          remember({ value, kind: fieldKind(inputType, autocomplete) });
      } else if (input && !nonTextInputTypes.has(inputType)) {
        throw new Error();
      }
      if (textValues.has(node)) {
        if (!textarea) throw new Error();
        remember({ value: string(textValues.get(node)), kind: fieldKind('', autocomplete) });
      } else if (textarea) {
        throw new Error();
      }

      if (children.has(node)) {
        const child = index(children.get(node), entries.length);
        if (type !== 1 || !['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(tag)) throw new Error();
        if (new URL(entries[child].url).origin === origin) verify(child, id, visible());
      }
    }
    if (rootElements !== 1) throw new Error();

    // The light-DOM editor's textContent is the concatenation of its text nodes.
    // A flat-tree shadow/slot boundary can change that sequence. The final
    // isolated scan covers the original tree of editors seen in preflight.
    for (let node = length - 1; node > 0; node--) {
      const start = editorStarts.get(node);
      if (start !== undefined) {
        if (flattened[node]) {
          const id = backendIds[node];
          if (typeof id !== 'number' || !match.coveredNodes.has(id)) throw new Error();
        } else {
          let value = '';
          for (let part = start; part < textEnds[node]; part++) {
            if (value.length + editorText[part].length > fieldValueLimit) throw new Error();
            value += editorText[part];
          }
          remember({ value, kind: 'login' });
        }
      }
      const parent = index(parents[node], node);
      textEnds[parent] = Math.max(textEnds[parent], textEnds[node]);
      flattened[parent] ||= flattened[node];
    }
  }

  const root = entries.findIndex(({ id }) => id === rootId);
  verify(index(root, entries.length), null, true);
  if (
    seen.size !== expected.size ||
    entries.some(({ id, url }) => new URL(url).origin === origin && !seen.has(id))
  )
    throw new Error();
}

export declare const assertLoginSnapshot: typeof assertSnapshot;
export declare const loginSnapshotStyles: typeof computedStyles;
export declare const loginFieldValueLimit: typeof fieldValueLimit;
exports.assertLoginSnapshot = assertSnapshot;
exports.loginSnapshotStyles = computedStyles;
exports.loginFieldValueLimit = fieldValueLimit;
