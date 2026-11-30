'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type ApiError } from '../../lib/api';
import {
  patchPhoto,
  photoSlotsLeft,
  photoSubmitBlock,
  uploadedPhotoKeys,
  type ReviewPhoto,
} from '../../lib/review-photos';

/** A photo being written into a review: the state the form sees, plus the file and preview kept for retry. */
interface Held {
  file: File;
  previewUrl: string;
}

/**
 * Photos attached to a review that is still being written. Each photo goes to
 * POST /reviews/media/upload (raw bytes, same pattern as every other upload on
 * the platform) and ends in exactly one of: done (has a storage key), failed
 * (with the server's own message), or removed. Nothing here touches the
 * rating/title/body — a failed photo can never cost the buyer their text.
 */
export function useReviewPhotos() {
  const [photos, setPhotos] = useState<ReviewPhoto[]>([]);
  const held = useRef(new Map<string, Held>());
  const seq = useRef(0);

  useEffect(() => {
    const map = held.current;
    return () => {
      for (const h of map.values()) URL.revokeObjectURL(h.previewUrl);
      map.clear();
    };
  }, []);

  const send = useCallback(async (id: string) => {
    const h = held.current.get(id);
    if (!h) return;
    setPhotos((ps) => patchPhoto(ps, id, { state: 'uploading', error: undefined }));
    try {
      const { key } = await api.upload<{ key: string }>(
        `/reviews/media/upload?filename=${encodeURIComponent(h.file.name)}`,
        h.file,
      );
      // The photo may have been removed while it was uploading; patchPhoto then no-ops.
      setPhotos((ps) => patchPhoto(ps, id, { state: 'done', key }));
    } catch (e) {
      const err = e as Partial<ApiError> | undefined;
      const noAnswer = err?.status === undefined;
      setPhotos((ps) =>
        patchPhoto(ps, id, {
          state: 'failed',
          error: noAnswer
            ? 'No connection, so we cannot tell whether this photo uploaded. Retry it.'
            : (err?.message ?? 'The photo did not upload.'),
        }),
      );
    }
  }, []);

  const add = useCallback(
    (files: File[]) => {
      const room = photoSlotsLeft(photos);
      const take = files.slice(0, room);
      const added: ReviewPhoto[] = take.map((file) => {
        seq.current += 1;
        const id = `photo-${seq.current}`;
        held.current.set(id, { file, previewUrl: URL.createObjectURL(file) });
        return { id, name: file.name, state: 'uploading' as const };
      });
      if (added.length === 0) return;
      setPhotos((ps) => [...ps, ...added]);
      for (const p of added) void send(p.id);
    },
    [photos, send],
  );

  const remove = useCallback((id: string) => {
    const h = held.current.get(id);
    if (h) URL.revokeObjectURL(h.previewUrl);
    held.current.delete(id);
    setPhotos((ps) => ps.filter((p) => p.id !== id));
  }, []);

  const previewOf = useCallback((id: string) => held.current.get(id)?.previewUrl ?? null, []);

  return {
    photos,
    add,
    remove,
    retry: send,
    previewOf,
    slotsLeft: photoSlotsLeft(photos),
    blockReason: photoSubmitBlock(photos),
    keys: () => uploadedPhotoKeys(photos),
  };
}
