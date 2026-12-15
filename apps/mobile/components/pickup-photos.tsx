import { useState } from 'react';
import { Image, Text, View } from 'react-native';
import { Banner, Button, Card, colors, SectionLabel } from './ui';
import { mobileApi } from '../lib/api';
import { errorMessage } from '../lib/http';
import { choosePhoto, UPLOAD_LIMITS, uploadFile } from '../lib/files';
import { legAction, type LegJob } from '../lib/driver-legs';

/**
 * Pickup evidence on the driver's own leg, over the same two routes web uses. Shown under web's
 * rule: once the job is accepted (contact details unlocked), with "add" only while the job can
 * still act. The server adds to what is already there and enforces the cap.
 */
export function PickupPhotos({ job, onSaved }: { job: LegJob; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);

  const accepted = job.contactUnlocked ?? job.addressUnlocked;
  const urls = job.pickupPhotoUrls ?? [];
  const canAdd = legAction(job) !== null;
  if (!accepted || (!canAdd && urls.length === 0)) return null;

  async function add() {
    setBusy(true);
    setError(null);
    setAdded(false);
    try {
      const file = await choosePhoto();
      if (!file) return;
      const key = await uploadFile(mobileApi, `/driver/shipping-jobs/${job.id}/pickup-photo/upload`, file, 'photo');
      await mobileApi.post(`/driver/shipping-jobs/${job.id}/pickup-photo/confirm`, { photoKeys: [key] });
      setAdded(true);
      onSaved();
    } catch (e) {
      setError(errorMessage(e, 'The photo was not attached.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <SectionLabel>Pickup photos</SectionLabel>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
        {urls.map((uri, i) => (
          <Image key={uri} source={{ uri }} accessibilityLabel={`Pickup photo ${i + 1}`} style={{ width: 80, height: 80, borderRadius: 8, marginRight: 8, marginBottom: 8 }} />
        ))}
      </View>
      {canAdd ? (
        <>
          <Text style={{ color: colors.muted, marginBottom: 8 }}>
            Optional. Take the picture with your camera app first, then add it here. {UPLOAD_LIMITS.photo.text}.
          </Text>
          <Button label="Add pickup photo" variant="secondary" busy={busy} onPress={() => void add()} />
        </>
      ) : null}
      {added ? <Banner tone="info">Photo attached.</Banner> : null}
      {error ? <Banner tone="error">{error}</Banner> : null}
    </Card>
  );
}
