'use client';

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type * as LeafletNS from 'leaflet';
// Leaflet's stylesheet. A static import is what Next expects; it is scoped to
// this component's chunk, which only the checkout route loads.
import 'leaflet/dist/leaflet.css';
import { BELIZE_BOUNDS, DISTRICT_CENTROIDS, OUT_OF_BOUNDS_MESSAGE, asDistrict, isWithinBelize, type Coordinates } from '@bmpl/shared';
import { api } from '../../lib/api';
import { Alert, Button, Input, Spinner } from '../ui';
import { FullScreenMapModal } from './FullScreenMapModal';
import { attachCooperativeMapDrag } from './cooperative-map-drag';

interface GeocodeResult {
  label: string;
  latitude: number;
  longitude: number;
}

/** Belize City — where the map opens before the customer has done anything. */
const DEFAULT_CENTRE: Coordinates = { latitude: 17.4995, longitude: -88.1976 };
const DEFAULT_ZOOM = 13;
const PINNED_ZOOM = 17;

/** How long to wait for a GPS fix before telling the customer it isn't coming. */
const GEO_TIMEOUT_MS = 12_000;

/**
 * Accuracy bands, in metres.
 *
 * A phone with GPS typically reports single-digit to tens of metres. A desktop
 * has no GPS at all and derives position from Wi-Fi or IP, which is routinely
 * 100 m to several kilometres out — one tester saw "109 m" on a computer and a
 * few metres on their phone, and reasonably wondered whether the map was broken.
 * It was not: the browser was reporting an honest, and honestly vague, fix.
 *
 * So the number is always shown, and the wording changes with it. Anything
 * beyond GOOD_M asks the customer to check the pin rather than presenting the
 * result as their doorstep.
 */
const GOOD_ACCURACY_M = 25;
const FAIR_ACCURACY_M = 100;

type GeoState =
  | { kind: 'idle' }
  | { kind: 'locating' }
  | { kind: 'error'; message: string }
  | { kind: 'located'; accuracyM: number | null };

/** How to describe a reported accuracy, and whether to nudge for a correction. */
function describeAccuracy(m: number | null): { tone: 'success' | 'warning'; text: string; nudge: string | null } {
  if (m == null) return { tone: 'success', text: 'Location detected.', nudge: null };
  const rounded = m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`;
  if (m <= GOOD_ACCURACY_M) {
    return { tone: 'success', text: `Location detected — accurate to about ${rounded}.`, nudge: null };
  }
  if (m <= FAIR_ACCURACY_M) {
    return {
      tone: 'success',
      text: `Location detected — accurate to about ${rounded}.`,
      nudge: 'Worth a quick check — drag the pin if it isn’t quite on your door.',
    };
  }
  return {
    tone: 'warning',
    text: `Location detected — accurate to about ${rounded}.`,
    nudge:
      'Your device gave an approximate position — that is normal on a computer, which has no GPS. Drag the pin to your exact delivery point.',
  };
}

interface LocationPickerProps {
  value: Coordinates | null;
  onChange: (next: Coordinates | null) => void;
  disabled?: boolean;
  /**
   * The typed street address, so the customer can find it on the map.
   *
   * When supplied, a "Show my address" button geocodes THIS text. The picker
   * ALSO always shows its own search box (owner behaviour 6, MDF-543) for a
   * business or landmark that has no street address to type into the form in
   * the first place -- the two are both rendered and clearly labelled, never
   * one in place of the other. Omitted entirely (not just empty), there is no
   * "Show my address" button (nothing to geocode) and the picker is
   * STANDALONE: the search box is the only lookup, with wording to match.
   */
  address?: string;
  /** The chosen district — the map follows it immediately, with no network call. */
  district?: string;
  /** Section heading. Defaults to the customer wording. */
  heading?: string;
  /** Explanatory line under the heading. Defaults to the customer wording. */
  hint?: string;
  /**
   * Look the typed address up automatically and drop a provisional pin.
   *
   * For forms where seeing the address on a map IS the point, rather than an
   * optional extra. The pin is still provisional and still draggable — this only
   * removes the step of asking the customer to press a button to see something
   * we could have shown them.
   */
  autoLocateAddress?: boolean;
}

/**
 * Pick the exact delivery spot on a map, the way you'd share a location in a
 * messaging app.
 *
 * WHY THIS EXISTS: Belize street addresses are frequently not findable. "412
 * Hummingbird Highway Extension, behind the old bridge" is a real address and a
 * useless navigation target. A pin is unambiguous, and it also upgrades the
 * driver's route estimate from a district-centroid guess to a real distance.
 *
 * Leaflet + OpenStreetMap, deliberately: no API key, no billing account, no
 * per-load cost. Leaflet is imported dynamically inside an effect so neither it
 * nor its CSS reaches any other page's bundle — only the routes that actually
 * show a map (checkout, and the vendor's pickup locations) pay for it.
 *
 * The pin is OPTIONAL. A customer who refuses location permission, or whose GPS
 * fails, or who simply doesn't want to, completes checkout on the typed address
 * exactly as before. Nothing here is allowed to become a wall.
 *
 * EDWARD REQ 8: the embedded map is a fixed 256px box, which is workably small
 * for glancing at a pin but cramped for placing or dragging one precisely with
 * a thumb. This component now renders `LocationPickerBody` twice — once
 * embedded, once (on request) inside `FullScreenMapModal` — exactly the
 * ExpandableRouteMap/MapPreview pattern (BMPL-182/BMPL-210): two independent
 * Leaflet instances, never mounted at the same time, so expanding never pays
 * for two live maps and never fights over one DOM node. `value` is owned by
 * the caller, so the pin itself survives the switch; only the map's own
 * transient state (GPS accuracy circle, address-lookup results) does not —
 * the same accepted trade ExpandableRouteMap's own viewport already makes.
 *
 * MDF-485 M1/M2, owner behaviour 10 ("confirm or cancel the selection"): the
 * full-screen map edits a DRAFT, seeded from `value` every time it opens, and
 * only calls the caller's `onChange` from the confirm button. Closing any
 * other way (✕, Escape) discards the draft untouched -- the embedded value
 * the picker opened with survives exactly as it was. The embedded body below
 * still reports every tap/drag live, same as always: it has no confirm/cancel
 * chrome of its own, and the surrounding form's own save is the real confirm.
 * (god, 2026-11-05: re-verified against the diff and confirmed this scoping
 * — the embedded body always gets the real `value`/`onChange`, so
 * `AddressField`'s `movedFromSaved` keeps reacting live; only the
 * modal-rendered body is handed the draft — holds, and is the stronger
 * design: zero transient `onChange` writes, versus one write-then-undo.)
 *
 * SOURCE OF TRUTH: apps/web/components/maps/LocationPicker.tsx. PORTED FROM
 * THERE verbatim (same sprint as the admin-pins task that added this file),
 * together with the already-ported FullScreenMapModal.tsx and
 * cooperative-map-drag.ts in this directory (MDF-538) -- a near-duplicate,
 * not a refactor of it, for the same reason those two are duplicated rather
 * than shared from packages/ui: see FullScreenMapModal.tsx's own header
 * comment in this directory. A fix made to one copy (props, behaviour or
 * fallback wording) must be applied to the other; this is a known, accepted
 * duplication across the app boundary, not a drift to tolerate.
 */
export function LocationPicker(props: LocationPickerProps) {
  const [expanded, setExpanded] = useState(false);
  const [draft, setDraft] = useState<Coordinates | null>(props.value);

  function openExpanded() {
    setDraft(props.value);
    setExpanded(true);
  }
  function confirmExpanded() {
    props.onChange(draft);
    setExpanded(false);
  }
  function cancelExpanded() {
    setExpanded(false);
  }

  return (
    <>
      {!expanded && <LocationPickerBody {...props} onExpand={openExpanded} />}
      <FullScreenMapModal
        open={expanded}
        onClose={cancelExpanded}
        onConfirm={confirmExpanded}
        title={props.heading ?? 'Delivery location'}
        confirmLabel="Use this location"
      >
        {expanded && <LocationPickerBody {...props} value={draft} onChange={setDraft} inModal />}
      </FullScreenMapModal>
    </>
  );
}

function LocationPickerBody({
  value,
  onChange,
  disabled,
  address,
  district,
  heading,
  hint,
  autoLocateAddress,
  inModal = false,
  onExpand,
}: LocationPickerProps & { inModal?: boolean; onExpand?: () => void }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<LeafletNS.Map | null>(null);
  const markerRef = useRef<LeafletNS.Marker | null>(null);
  /** The translucent "somewhere in here" circle drawn around a GPS fix. */
  const accuracyRef = useRef<LeafletNS.Circle | null>(null);
  const leafletRef = useRef<typeof LeafletNS | null>(null);
  const detachDragRef = useRef<(() => void) | null>(null);
  // Read inside the map callbacks without re-running the setup effect.
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const [ready, setReady] = useState(false);
  /** Leaflet's chunk failed to load, or threw while building the map (CDN
   *  tile host unreachable, an ad blocker on the OSM request, offline). The
   *  box used to just sit on "Loading map…" forever with no way to tell
   *  that apart from an ordinary slow load — this is the defined, readable
   *  state the map-failing-to-load path needs. The pin stays optional
   *  either way: the customer can still submit on the typed address. */
  const [loadError, setLoadError] = useState(false);
  const [geo, setGeo] = useState<GeoState>({ kind: 'idle' });
  const [outOfBounds, setOutOfBounds] = useState(false);
  /**
   * Is the current pin still exactly where the DEVICE put it?
   *
   * State rather than a ref because the accuracy wording below depends on it and
   * has to re-render when it flips. False the instant the customer taps or drags:
   * their own choice has no margin of error to quote.
   */
  const [pinIsFromGps, setPinIsFromGps] = useState(false);
  const [lookup, setLookup] = useState<{ busy: boolean; message: string | null; results: GeocodeResult[] }>({
    busy: false,
    message: null,
    results: [],
  });
  /** Only read when `address` is omitted -- see `standalone` below. */
  const [searchQuery, setSearchQuery] = useState('');
  /** No caller-supplied address text: the picker needs its own search box. */
  const standalone = address === undefined;
  const headingId = useId();
  const accuracy = describeAccuracy(geo.kind === 'located' ? geo.accuracyM : null);

  /** Remove the GPS uncertainty circle. */
  const clearAccuracyCircle = useCallback(() => {
    accuracyRef.current?.remove();
    accuracyRef.current = null;
  }, []);

  /**
   * Move (or create) the marker and tell the parent, rejecting anything outside
   * Belize.
   *
   * `fromGps` is what decides whether the uncertainty circle survives. A GPS fix
   * genuinely is "somewhere in this circle" and should say so. The moment the
   * customer taps or drags, the pin is a deliberate human choice and continuing
   * to draw a margin of error around it would misrepresent it as still automatic.
   *
   * Returns whether it actually placed the pin. `false` means there was no live
   * map to place it on — the caller MUST check this before reporting success:
   * `useCurrentLocation` below used to call this, then unconditionally report
   * "Location detected" regardless of the return, which is how a real GPS fix
   * obtained after the map's chunk failed to load got silently discarded while
   * the UI claimed success.
   */
  const place = useCallback((lat: number, lng: number, opts: { pan?: boolean; zoom?: number; fromGps?: boolean } = {}): boolean => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!L || !map) return false;

    if (!isWithinBelize(lat, lng)) {
      // Refused rather than stored. The server rejects it too — this only means
      // the customer finds out now instead of on submit.
      setOutOfBounds(true);
      return true;
    }
    setOutOfBounds(false);

    if (opts.fromGps) {
      setPinIsFromGps(true);
    } else {
      setPinIsFromGps(false);
      clearAccuracyCircle();
    }

    if (markerRef.current) {
      markerRef.current.setLatLng([lat, lng]);
    } else {
      markerRef.current = L.marker([lat, lng], { draggable: true, keyboard: true, autoPan: true })
        .addTo(map)
        .on('dragend', () => {
          const p = markerRef.current!.getLatLng();
          // A drag is a human decision — drop the uncertainty circle.
          place(p.lat, p.lng);
        });
    }
    if (opts.pan) map.setView([lat, lng], opts.zoom ?? map.getZoom());
    onChangeRef.current({ latitude: lat, longitude: lng });
    return true;
  }, [clearAccuracyCircle]);

  /** Draw the "your device thinks you're somewhere in here" circle. */
  const drawAccuracyCircle = useCallback((lat: number, lng: number, accuracyM: number) => {
    const L = leafletRef.current;
    const map = mapRef.current;
    if (!L || !map || !Number.isFinite(accuracyM) || accuracyM <= 0) return;
    accuracyRef.current?.remove();
    accuracyRef.current = L.circle([lat, lng], {
      radius: accuracyM,
      color: '#0ea5e9',
      weight: 1,
      fillColor: '#0ea5e9',
      fillOpacity: 0.12,
      interactive: false, // never steals a tap meant for the map
    }).addTo(map);
    // Frame the whole uncertainty, so a vague desktop fix visibly IS vague
    // rather than looking like a confident pin in the wrong place.
    map.fitBounds(accuracyRef.current.getBounds(), { maxZoom: PINNED_ZOOM, padding: [20, 20] });
  }, []);

  // Build the map once, client-side only.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      let L: typeof import('leaflet');
      try {
        L = (await import('leaflet')).default;
      } catch {
        if (!cancelled) setLoadError(true);
        return;
      }
      if (cancelled || !containerRef.current || mapRef.current) return;

      try {
        leafletRef.current = L;

        // The default marker icon resolves image URLs relative to the CSS, which
        // breaks under Next's asset hashing. An inline SVG avoids the whole
        // problem and needs no static files.
        const icon = L.divIcon({
          className: '',
          html:
            '<svg xmlns="http://www.w3.org/2000/svg" width="34" height="34" viewBox="0 0 24 24" fill="#0ea5e9" stroke="#ffffff" stroke-width="1.6">' +
            '<path d="M12 22s7-6.2 7-12A7 7 0 0 0 5 10c0 5.8 7 12 7 12Z"/><circle cx="12" cy="10" r="2.6" fill="#ffffff" stroke="none"/></svg>',
          iconSize: [34, 34],
          iconAnchor: [17, 32],
        });

        const start = value ?? DEFAULT_CENTRE;
        const map = L.map(containerRef.current, {
          center: [start.latitude, start.longitude],
          zoom: value ? PINNED_ZOOM : DEFAULT_ZOOM,
          // Desktop mouse-wheel zoom only -- off when embedded so an accidental
          // wheel-over doesn't hijack the page's own scroll, on for the
          // full-screen modal with no page underneath to protect. Observed in
          // Chromium with `hasTouch` at 375px, unfixed: this option alone (plus
          // the container's `touchAction: 'pan-y'`, below) did not stop a
          // one-finger swipe on the embedded map from panning the map instead
          // of scrolling the page -- a longer swipe never advanced `scrollY`
          // at all. `attachCooperativeMapDrag` (./cooperative-map-drag.ts),
          // wired up below once the map exists, is the actual fix for touch;
          // this option by itself only ever covered the desktop wheel.
          scrollWheelZoom: inModal,
          // Keep the customer inside the country they are ordering in.
          maxBounds: L.latLngBounds(
            [BELIZE_BOUNDS.minLatitude, BELIZE_BOUNDS.minLongitude],
            [BELIZE_BOUNDS.maxLatitude, BELIZE_BOUNDS.maxLongitude],
          ),
          maxBoundsViscosity: 0.8,
        });
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          attribution: '&copy; OpenStreetMap contributors',
        }).addTo(map);

        // Tapping the map is the manual placement path — no GPS required.
        map.on('click', (e: LeafletNS.LeafletMouseEvent) => place(e.latlng.lat, e.latlng.lng));

        // Embedded only: the modal owns every gesture already (no page scroll
        // underneath to protect), so this is deliberately skipped there.
        if (!inModal) {
          detachDragRef.current = attachCooperativeMapDrag(map, containerRef.current);
        }

        mapRef.current = map;
        L.Marker.prototype.options.icon = icon;
        if (value) place(value.latitude, value.longitude, { pan: true, zoom: PINNED_ZOOM });
        setReady(true);
        // The container is often sized by CSS after mount; without this the tiles
        // render into a stale box and the map looks half-drawn.
        setTimeout(() => map.invalidateSize(), 0);
      } catch {
        // Thrown synchronously while building the map itself (container
        // detached between the await above and here, or Leaflet rejecting
        // the tile host). Same readable state as an import failure -- the
        // customer still has the typed address, which is the whole point of
        // the pin being optional.
        if (!cancelled) setLoadError(true);
      }
    })();

    return () => {
      cancelled = true;
      detachDragRef.current?.();
      detachDragRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
    // Intentionally once: `value` is the seed, and later changes come from the
    // map itself. Re-running would tear the map down mid-interaction.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /**
   * Follow the chosen district.
   *
   * The map used to open on Belize City and stay there whatever the customer
   * selected, so someone ordering to Punta Gorda was looking at a map 200 km
   * from their address and had to hunt for themselves. District centroids are
   * already in @bmpl/shared, so this is instant and needs no network — which
   * makes it the reliable half of "show me my address": it always works, even
   * when the address lookup below finds nothing.
   *
   * Only moves the VIEW. An existing pin is never touched — the customer placed
   * it deliberately and changing the district must not silently relocate it.
   */
  useEffect(() => {
    const map = mapRef.current;
    const d = asDistrict(district ?? null);
    if (!map || !d || markerRef.current) return;
    const c = DISTRICT_CENTROIDS[d];
    map.setView([c.latitude, c.longitude], DEFAULT_ZOOM);
  }, [district, ready]);

  /**
   * Look a typed query up on the map and drop a provisional pin on the best
   * match. Shared by "Show my address" (the typed form address) and the
   * search box (a freely typed address, business or landmark, MDF-543) below
   * -- same endpoint, same best-effort behaviour; only the source of the query
   * text and the empty-query message differ.
   *
   * Best-effort by design. OpenStreetMap's Belize address coverage is patchy, so
   * a miss is normal and is reported as "place the pin yourself" rather than as
   * an error the customer has to fix. A hit drops a PROVISIONAL pin the customer
   * is asked to confirm or drag — the pin stays the authoritative location, and
   * a geocoder's guess never silently becomes the delivery address.
   */
  const geocode = useCallback(async (query: string, emptyMessage: string) => {
    const q = query.trim();
    if (q.length < 3) {
      setLookup({ busy: false, message: emptyMessage, results: [] });
      return;
    }
    setLookup({ busy: true, message: null, results: [] });
    try {
      const res = await api.get<{ results: GeocodeResult[] }>(
        `/geocode?q=${encodeURIComponent(q)}${district ? `&district=${encodeURIComponent(district)}` : ''}`,
      );
      if (res.results.length === 0) {
        setLookup({
          busy: false,
          message: 'We couldn’t find that on the map — many Belize places aren’t mapped. Tap the map to place your pin.',
          results: [],
        });
        return;
      }
      const best = res.results[0]!;
      place(best.latitude, best.longitude, { pan: true, zoom: PINNED_ZOOM });
      setLookup({ busy: false, message: null, results: res.results });
    } catch {
      setLookup({
        busy: false,
        message: 'Search isn’t available right now. Tap the map to place your pin instead.',
        results: [],
      });
    }
  }, [district, place]);

  /** "Show my address": geocodes the street/city text already in the form. */
  const findAddress = useCallback(
    () => geocode(address ?? '', 'Type your street address above first, then tap this.'),
    [geocode, address],
  );

  /**
   * The search box: geocodes whatever the customer typed THERE, never
   * `address` -- this is the path for a business or landmark that has no
   * street address to type into the form in the first place (MDF-543, owner
   * behaviour 6). Submit-driven only, same as `findAddress` -- never
   * search-as-you-type, which would breach Nominatim's ~1 request/sec policy
   * from a single user typing. See LocationPicker.search.test.tsx's
   * "makes no request from typing alone" for the test that proves it.
   */
  const searchPlace = useCallback(
    () => geocode(searchQuery, 'Type an address, business or landmark above first, then search.'),
    [geocode, searchQuery],
  );

  /**
   * Put the typed address on the map without being asked.
   *
   * Debounced, and only while the customer has not placed a pin of their own —
   * re-geocoding after somebody has dragged the pin where they want it would
   * throw their answer away and replace it with a guess.
   */
  useEffect(() => {
    if (!autoLocateAddress) return;
    if (value) return;
    const q = (address ?? '').trim();
    if (q.length < 4) return;
    const t = setTimeout(() => void findAddress(), 700);
    return () => clearTimeout(t);
  }, [autoLocateAddress, address, district, value, findAddress]);

  /** GPS. Every failure path ends with the customer still able to continue. */
  const useCurrentLocation = useCallback(() => {
    if (!('geolocation' in navigator)) {
      setGeo({ kind: 'error', message: 'This device can’t share its location. Tap the map to place the pin instead.' });
      return;
    }
    setGeo({ kind: 'locating' });
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude, accuracy } = pos.coords;
        if (!isWithinBelize(latitude, longitude)) {
          setGeo({
            kind: 'error',
            message: 'Your device reports a location outside Belize. Tap the map to place the pin instead.',
          });
          return;
        }
        const placed = place(latitude, longitude, { pan: true, zoom: PINNED_ZOOM, fromGps: true });
        if (!placed) {
          // The map died (chunk load failed, or threw) in the time between this
          // request starting and the GPS fix coming back. The fix itself is real
          // and must not be reported as a success we then throw away — say
          // plainly that the map is unavailable, same wording as `loadError`'s
          // own alert, rather than a false "Location detected."
          setGeo({
            kind: 'error',
            message: 'The map couldn’t load, so your location couldn’t be placed on it. Reload the page to try again — or continue on the address you’ve given.',
          });
          return;
        }
        if (Number.isFinite(accuracy) && accuracy > 0) drawAccuracyCircle(latitude, longitude, accuracy);
        setGeo({ kind: 'located', accuracyM: Number.isFinite(accuracy) ? Math.round(accuracy) : null });
      },
      (err) => {
        const message =
          err.code === err.PERMISSION_DENIED
            ? 'Location permission was declined. You can still tap the map to place the pin.'
            : err.code === err.POSITION_UNAVAILABLE
              ? 'Your location isn’t available right now. Tap the map to place the pin instead.'
              : 'Finding your location took too long. Tap the map to place the pin instead.';
        setGeo({ kind: 'error', message });
      },
      { enableHighAccuracy: true, timeout: GEO_TIMEOUT_MS, maximumAge: 0 },
    );
  }, [drawAccuracyCircle, place]);

  const clear = useCallback(() => {
    markerRef.current?.remove();
    markerRef.current = null;
    clearAccuracyCircle();
    setPinIsFromGps(false);
    setGeo({ kind: 'idle' });
    setOutOfBounds(false);
    onChangeRef.current(null);
  }, [clearAccuracyCircle]);

  // MDF-543: on every picker, alongside "Show my address" when that button is
  // also present -- the two do different jobs (geocode the typed form address
  // vs. find a place that has no street address at all), and hiding one
  // behind the other's absence left this box reachable only in tests, never
  // by a customer (every live caller already passes `address`). The caption
  // only appears when "Show my address" is also on screen, so the two stay
  // visually distinct without changing wording for the standalone case.
  const searchBox = (
    <div className="mt-3">
      {!standalone && (
        <p className="mb-1 text-xs text-slate-500">
          Can&rsquo;t find it by address? Search for a nearby business or landmark instead.
        </p>
      )}
      <div className="flex gap-2">
        <Input
          type="search"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void searchPlace();
            }
          }}
          placeholder="Search address, business or landmark"
          aria-label="Search for an address, business or landmark on the map"
          disabled={disabled || loadError}
          className="min-h-[44px] flex-1 !border-slate-300 !text-slate-900"
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-[44px] !border-slate-300 !text-slate-900"
          disabled={disabled || loadError || lookup.busy || searchQuery.trim().length === 0}
          onClick={searchPlace}
          aria-label="Search for this on the map"
        >
          {lookup.busy ? <Spinner className="h-4 w-4" /> : '🔎 Search'}
        </Button>
      </div>
    </div>
  );

  const buttons = (
    <div className="mt-3 flex flex-wrap gap-2">
      <Button
        type="button"
        variant="outline"
        size="sm"
        // The primary action here, tapped one-handed. `size="sm"` renders 34px,
        // which is below a comfortable target, so the height is set explicitly.
        // !border/!text: this row sits in a literal bg-white box regardless of theme
        // (map controls, never the dark mural), so the outline variant's theme-aware
        // --bmpl-border/--bmpl-text tokens are wrong here -- under glass they resolve
        // to near-white-on-white (Edward #1, ratio 1.07). Same override Header/Hero
        // already use for the inverse case (light text on a dark hero).
        className="min-h-[44px] flex-1 sm:flex-none !border-slate-300 !text-slate-900"
        disabled={disabled || loadError || geo.kind === 'locating'}
        onClick={useCurrentLocation}
        aria-label="Use my current location to place the delivery pin"
      >
        {geo.kind === 'locating' ? 'Finding you…' : '📍 Use my current location'}
      </Button>
      {!standalone && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-[44px] flex-1 sm:flex-none !border-slate-300 !text-slate-900"
          disabled={disabled || loadError || lookup.busy}
          onClick={findAddress}
          aria-label="Show the address you typed on the map"
        >
          {lookup.busy ? <Spinner className="h-4 w-4" /> : '🔎 Show my address'}
        </Button>
      )}
      {value && (
        <Button type="button" variant="outline" size="sm" className="min-h-[44px] !border-slate-300 !text-slate-900" disabled={disabled} onClick={clear}>
          Remove pin
        </Button>
      )}
      {/* `useCurrentLocation` and `findAddress` both end up calling `place()`,
          which is a no-op without a live map instance -- disabling them here
          (rather than letting them fail silently) is what makes the failure
          readable instead of just unresponsive. Full screen would only open
          onto a second attempt at the same map that just failed, so it is
          disabled for the same reason. */}
      {!inModal && onExpand && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-[44px] !border-slate-300 !text-slate-900"
          disabled={disabled || loadError}
          onClick={onExpand}
          aria-label="Open the map full screen to place the pin more precisely"
        >
          ⛶ Full screen
        </Button>
      )}
    </div>
  );

  const messages = (
    <>
      {loadError && (
        <Alert tone="warning" className="mt-3">
          The map couldn’t load, so you can’t place or drag a pin right now. Reload the page to try again — or
          continue on the address you’ve given, which your driver can still be sent to.
        </Alert>
      )}
      {geo.kind === 'error' && (
        <Alert tone="warning" className="mt-3">
          {geo.message}
        </Alert>
      )}
      {lookup.message && (
        <Alert tone="info" className="mt-3">
          {lookup.message}
        </Alert>
      )}
      {lookup.results.length > 0 && (
        <div className="mt-3 rounded-bmpl-md bg-slate-50 p-2.5">
          <p className="text-xs font-semibold text-belize-navy">
            Is this the right place? Drag the pin if it&rsquo;s slightly off.
          </p>
          <p className="mt-0.5 break-words text-xs text-slate-500">{lookup.results[0]!.label}</p>
          {lookup.results.length > 1 && (
            <details className="mt-1.5">
              <summary className="flex min-h-11 cursor-pointer items-center text-xs font-medium text-belize-blue">
                Not right? {lookup.results.length - 1} other match{lookup.results.length > 2 ? 'es' : ''}
              </summary>
              <ul className="mt-1 space-y-1">
                {lookup.results.slice(1).map((r) => (
                  <li key={`${r.latitude},${r.longitude}`}>
                    <button
                      type="button"
                      onClick={() => {
                        place(r.latitude, r.longitude, { pan: true, zoom: PINNED_ZOOM });
                        setLookup((l) => ({ ...l, results: [r, ...l.results.filter((x) => x !== r)] }));
                      }}
                      className="w-full break-words rounded px-2 py-1.5 text-left text-xs text-slate-600 transition hover:bg-white"
                    >
                      {r.label}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {outOfBounds && (
        <Alert tone="warning" className="mt-3">
          {OUT_OF_BOUNDS_MESSAGE}
        </Alert>
      )}
    </>
  );

  const status = (
    <div aria-live="polite" className="mt-2 text-sm">
      {value ? (
        <>
          <p className="font-semibold text-emerald-700">✓ Location selected</p>
          {/*
            MDF-485 M1/M2, owner behaviour 9 (god OVERRULES noted-not-a-gap):
            "display the selected location AND its coordinates" is a named
            requirement, not an optional disclosure -- in Belize the
            coordinate is frequently the only unambiguous thing on screen, so
            it must be visible the instant a pin exists, with no tap. This
            used to live behind a <details> at the bottom of the embedded-only
            render; it is here now, in `status`, so both the embedded and
            full-screen bodies show it without one.
          */}
          <p className="mt-0.5 font-mono text-xs text-slate-500">
            {value.latitude.toFixed(6)}, {value.longitude.toFixed(6)}
          </p>
          {/* The accuracy line only applies while the pin is still where the
              DEVICE put it. `place` clears the circle on any manual tap or
              drag, so once the customer has corrected it we stop quoting a
              margin of error at them for a point they chose themselves. */}
          {geo.kind === 'located' && pinIsFromGps && (
            <>
              <p className={`mt-0.5 ${accuracy.tone === 'warning' ? 'text-amber-700' : 'text-slate-500'}`}>
                {accuracy.text}
              </p>
              {accuracy.nudge && <p className="mt-0.5 text-xs text-slate-500">{accuracy.nudge}</p>}
            </>
          )}
        </>
      ) : (
        <p className="text-slate-500">
          {standalone ? 'No pin yet.' : 'No pin yet — your typed address will be used.'}
        </p>
      )}
    </div>
  );

  const mapBox = (
    <div
      ref={containerRef}
      className={
        inModal
          ? 'relative isolate min-h-0 flex-1 bg-slate-100'
          : '-mx-2.5 isolate mt-3 h-64 overflow-hidden border-y border-slate-200 bg-slate-100 sm:mx-0 sm:rounded-bmpl-md sm:border'
      }
      // Embedded: pan-y disables the browser's own native pinch-zoom and
      // horizontal pan on this element. Observed in Chromium with hasTouch
      // at 375px: by itself (before `attachCooperativeMapDrag`, above) it
      // did not stop a one-finger swipe here from panning the map instead
      // of the page. In the modal there is no page underneath to protect,
      // so the map owning every gesture is intentional, not a gap.
      //
      // `isolate` (both branches) scopes Leaflet's own internal z-index
      // stacking (its marker/popup/tooltip panes go up to 700) to this box
      // alone, so it can never paint over a page's fixed/sticky chrome
      // elsewhere -- the root cause of the map overlapping the booking
      // page's "Pay & book shipment" footer. A page-specific z-index on the
      // footer would have papered over this one instance; a map embedded on
      // any future page would still carry the same bug until a human
      // noticed it on a screenshot again.
      style={{ touchAction: inModal ? 'none' : 'pan-y' }}
      role="application"
      aria-label="Map for choosing your delivery location. Use the current-location button, or tap the map to place the pin."
    />
  );

  if (inModal) {
    // FullScreenMapModal already supplies the dialog chrome (title bar,
    // Escape/✕, and a full-width "Use this location" confirm button at the
    // bottom) — this body only fills the middle: a compact controls strip,
    // then the map filling whatever space remains.
    return (
      <div className="flex h-full flex-col">
        <div className="shrink-0 px-3 pt-3">
          <p className="text-xs text-slate-500">
            {hint ?? 'Tap the map to place the pin, then drag it until it is exactly right.'}
          </p>
          {searchBox}
          {buttons}
          {messages}
        </div>
        {mapBox}
        {!ready && !loadError && <p className="shrink-0 px-3 py-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">Loading map…</p>}
        <div className="shrink-0 border-t border-slate-200 px-3 py-2">{status}</div>
      </div>
    );
  }

  return (
    <section
      aria-labelledby={headingId}
      className="bmpl-surface-onlight overflow-hidden rounded-bmpl-md border p-2.5 sm:p-4"
    >
      {/*
        `.bmpl-label` alone reaches for --bmpl-text-muted, which is
        THEME-ADAPTIVE: under the glass dashboard it resolves to a light,
        near-white value, correct for a glass surface and invisible here,
        because this section is a FIXED light box (map controls, never the
        dark mural -- see `.bmpl-surface-onlight` on the <section> above).
        Overriding the colour explicitly to the matching FIXED token is the
        same pattern Edward's map-control buttons below already use for
        this exact component -- this heading was simply missed by that
        pass, because it had no colour class at all to find by grep ("Check
        the location on the map", ratio ~1.07 under glass).
      */}
      <h3 id={headingId} className="bmpl-label text-[color:var(--bmpl-oncolor-light-text-muted)]">
        {heading ?? 'Delivery location'}
      </h3>
      <p className="mt-0.5 text-xs text-slate-500">
        {hint ??
          (standalone
            ? 'Search for an address, business or landmark, use your current location, or tap the map to place the pin.'
            : 'Place the pin at the exact spot where you want your order delivered — the map follows the district you choose. “Show my address” finds what you typed; if you don’t have a street address, search for a nearby business or landmark instead. This is optional, but it helps your driver find you.')}
      </p>

      {searchBox}
      {buttons}
      {messages}

      {mapBox}

      {!ready && !loadError && <p className="mt-2 text-xs text-[color:var(--bmpl-text-muted-strong)]">Loading map…</p>}

      {status}
    </section>
  );
}
