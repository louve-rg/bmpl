import { useState } from 'react';
import { Text } from 'react-native';
import { Banner, Button, colors } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import { choosePhoto, UPLOAD_LIMITS, uploadFile } from '../lib/files';

/** The API refuses more than this per handoff and says so; this only stops offering the button. */
export const MAX_HANDOFF_PHOTOS = 6;

/**
 * Proof-of-delivery photo(s) taken at the handover. Same picker and uploader as the pickup photos
 * (`lib/files`), but the keys are not attached here: they travel on the handover call itself
 * (`podPhotoKeys`), so this only holds them for the screen. Optional.
 */
export function HandoffPhotos({ legId, keys, onChange }: { legId: string; keys: string[]; onChange: (keys: string[]) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function add() {
    setBusy(true);
    setError(null);
    try {
      const file = await choosePhoto();
      if (!file) return;
      const key = await uploadFile(mobileApi, `/driver/shipping-jobs/${legId}/handoff-photo/upload`, file, 'photo');
      onChange([...keys, key]);
    } catch (e) {
      setError(errorMessage(e, 'The photo was not added.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Text style={{ color: colors.muted, marginTop: 10, marginBottom: 8 }}>
        Optional proof of delivery. Take the picture with your camera app first, then add it here. {UPLOAD_LIMITS.photo.text}.
      </Text>
      {keys.length > 0 ? (
        <Text style={{ color: colors.text, fontWeight: '600', marginBottom: 8 }}>
          {keys.length} {keys.length === 1 ? 'photo' : 'photos'} ready. {keys.length === 1 ? 'It is' : 'They are'} sent when you complete the handover.
        </Text>
      ) : null}
      {keys.length < MAX_HANDOFF_PHOTOS ? <Button label="Add delivery photo" variant="secondary" busy={busy} onPress={() => void add()} /> : null}
      {error ? <Banner tone="error">{error}</Banner> : null}
    </>
  );
}
