/** HTML5 drag/drop payloads (D37). No third-party DnD dependency. */

export const DND_ASSETS_MIME = "application/x-tauterm-library-assets";
export const DND_FOLDER_MIME = "application/x-tauterm-library-folder";
export const DND_VIEW_MIME = "application/x-tauterm-workspace-view";

export type SessionDragPayload =
  | { kind: "assets"; ids: string[] }
  | { kind: "folder"; folderId: string }
  | { kind: "view"; viewId: string };

export function encodeAssetsPayload(ids: readonly string[]): { mime: string; value: string } {
  const unique = [...new Set(ids.filter(Boolean))];
  return { mime: DND_ASSETS_MIME, value: JSON.stringify(unique) };
}

export function encodeFolderPayload(folderId: string): { mime: string; value: string } {
  return { mime: DND_FOLDER_MIME, value: folderId };
}

export function encodeViewPayload(viewId: string): { mime: string; value: string } {
  return { mime: DND_VIEW_MIME, value: viewId };
}

export type DragDataReader = {
  types: readonly string[] | DOMStringList;
  getData: (format: string) => string;
};

const ASSET_FALLBACK_PREFIX = "tauterm-assets:";
const FOLDER_FALLBACK_PREFIX = "tauterm-folder:";
const VIEW_FALLBACK_PREFIX = "tauterm-view:";

export function hasPotentialDragPayload(reader: Pick<DragDataReader, "types">): boolean {
  const types = Array.from(reader.types as ArrayLike<string>);
  return types.includes(DND_ASSETS_MIME) || types.includes(DND_FOLDER_MIME) || types.includes(DND_VIEW_MIME) || types.includes("text/plain");
}

export function readDragPayload(reader: DragDataReader): SessionDragPayload | null {
  const types = Array.from(reader.types as ArrayLike<string>);
  if (types.includes(DND_ASSETS_MIME)) {
    try {
      const parsed = JSON.parse(reader.getData(DND_ASSETS_MIME));
      if (Array.isArray(parsed)) {
        const ids = [...new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0))];
        if (ids.length > 0) return { kind: "assets", ids };
      }
    } catch { /* fall through to text/plain */ }
  }
  if (types.includes(DND_FOLDER_MIME)) {
    const folderId = reader.getData(DND_FOLDER_MIME);
    if (folderId) return { kind: "folder", folderId };
  }
  if (types.includes(DND_VIEW_MIME)) {
    const viewId = reader.getData(DND_VIEW_MIME);
    if (viewId) return { kind: "view", viewId };
  }
  // text/plain fallback for WebViews/hosts that do not preserve custom MIME types.
  const text = reader.getData("text/plain");
  if (text.startsWith(ASSET_FALLBACK_PREFIX)) {
    const ids = text.slice(ASSET_FALLBACK_PREFIX.length).split(",").filter(Boolean);
    if (ids.length > 0) return { kind: "assets", ids };
  }
  if (text.startsWith(FOLDER_FALLBACK_PREFIX)) {
    const folderId = text.slice(FOLDER_FALLBACK_PREFIX.length);
    if (folderId) return { kind: "folder", folderId };
  }
  if (text.startsWith(VIEW_FALLBACK_PREFIX)) {
    const viewId = text.slice(VIEW_FALLBACK_PREFIX.length);
    if (viewId) return { kind: "view", viewId };
  }
  return null;
}

export function writeDragPayload(dataTransfer: Pick<DataTransfer, "setData">, payload: SessionDragPayload): void {
  if (payload.kind === "assets") {
    const encoded = encodeAssetsPayload(payload.ids);
    dataTransfer.setData(encoded.mime, encoded.value);
    const unique = JSON.parse(encoded.value) as string[];
    dataTransfer.setData("text/plain", `${ASSET_FALLBACK_PREFIX}${unique.join(",")}`);
  } else if (payload.kind === "folder") {
    dataTransfer.setData(DND_FOLDER_MIME, payload.folderId);
    dataTransfer.setData("text/plain", `${FOLDER_FALLBACK_PREFIX}${payload.folderId}`);
  } else {
    dataTransfer.setData(DND_VIEW_MIME, payload.viewId);
    dataTransfer.setData("text/plain", `${VIEW_FALLBACK_PREFIX}${payload.viewId}`);
  }
}
