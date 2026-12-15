import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import { DOCUMENT_MIME_ALLOWLIST, MAX_DOCUMENT_BYTES, MAX_PRODUCT_IMAGE_BYTES, PRODUCT_IMAGE_MIME_ALLOWLIST } from '@bmpl/shared';
import type { ApiClient } from './http';

export interface PickedFile {
  uri: string;
  name: string;
  /** Null when the phone did not say. The server reads the real type from the bytes. */
  mime: string | null;
  size: number | null;
}

/** What the API enforces for each kind of upload. Same numbers: they come from @bmpl/shared. */
export const UPLOAD_LIMITS = {
  document: { maxBytes: MAX_DOCUMENT_BYTES, mimes: DOCUMENT_MIME_ALLOWLIST as readonly string[], text: 'PDF, JPEG, PNG, WebP or HEIC, up to 10 MB' },
  photo: { maxBytes: MAX_PRODUCT_IMAGE_BYTES, mimes: PRODUCT_IMAGE_MIME_ALLOWLIST as readonly string[], text: 'JPEG, PNG or WebP, up to 8 MB' },
} as const;
export type UploadKind = keyof typeof UPLOAD_LIMITS;

/** Why the server would refuse this file, or null. Only judges what the phone actually reported. */
export function fileProblem(file: PickedFile, kind: UploadKind): string | null {
  const limit = UPLOAD_LIMITS[kind];
  if (file.size != null && file.size > limit.maxBytes) return `${file.name} is too large. Use ${limit.text}.`;
  if (file.mime && !limit.mimes.includes(file.mime)) return `${file.name} is not a supported type. Use ${limit.text}.`;
  return null;
}

/** The phone's file browser. Null when the person backs out. */
export async function chooseDocument(): Promise<PickedFile | null> {
  const r = await DocumentPicker.getDocumentAsync({ type: [...DOCUMENT_MIME_ALLOWLIST], copyToCacheDirectory: true });
  const a = r.canceled ? undefined : r.assets[0];
  return a ? { uri: a.uri, name: a.name, mime: a.mimeType ?? null, size: a.size ?? null } : null;
}

/** The photo library only; the app never opens the camera. */
export async function choosePhoto(): Promise<PickedFile | null> {
  const r = await ImagePicker.launchImageLibraryAsync({ mediaTypes: ImagePicker.MediaTypeOptions.Images, quality: 0.8 });
  const a = r.canceled ? undefined : r.assets[0];
  return a ? { uri: a.uri, name: a.fileName ?? 'photo', mime: a.mimeType ?? null, size: a.fileSize ?? null } : null;
}

/** Send the file's bytes to one of the API's `.../upload` routes and return the storage key. */
export async function uploadFile(api: Pick<ApiClient, 'upload'>, path: string, file: PickedFile, kind: UploadKind): Promise<string> {
  const problem = fileProblem(file, kind);
  if (problem) throw new Error(problem);
  let bytes: Blob;
  try {
    bytes = await (await fetch(file.uri)).blob();
  } catch {
    throw new Error(`Could not read ${file.name} from this phone.`);
  }
  // The API reads a body only for the types it accepts; an unknown one goes as octet-stream and is sniffed there.
  const type = file.mime && (DOCUMENT_MIME_ALLOWLIST as readonly string[]).includes(file.mime) ? file.mime : 'application/octet-stream';
  const { key } = await api.upload<{ key: string }>(`${path}?filename=${encodeURIComponent(file.name)}`, bytes, type);
  return key;
}
