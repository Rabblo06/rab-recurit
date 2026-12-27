import { useState, useEffect, useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../shared/api';
import Drawer from '../../shared/components/Drawer';
import { toast } from '../../shared/lib/toast';
import { buildGeofencePayload, parseCoordinatePair, validateGeofence } from './venueGeofence';
import VenuePhotoField from './VenuePhotoField';
import AddressInput from '../../shared/components/AddressInput';
import StaffSelect from '../../shared/components/StaffSelect';
import { getApiErrorMessage, normalizeApiError } from '../../shared/lib/apiError';
import { notifyApiError } from '../../shared/lib/mutationFeedback';
import { updateRecordInCache } from '../../shared/lib/query/normalized-cache';

interface Venue {
  id: string;
  name: string;
  clientName: string | null;
  type: string;
  address: { line1?: string; line2?: string; city?: string; state?: string; postcode?: string; country?: string };
  instructions: string | null;
  breakPaid: boolean;
  defaultBreakMinutes: number | null;
  lat: number | null;
  lng: number | null;
  geofenceRadiusM: number;
  enforceGeofence: boolean;
  status: string;
  /** stored_file id of the venue profile photo (GET /files/:id), or null. Absent on an API that predates the field. */
  photoFileId?: string | null;
}

type PhotoOutcome = 'none' | 'uploaded' | 'removed' | 'failed';

/** The server is authoritative for photo type/size: a safe 400 message is shown, 413 names the limit, anything else (e.g. an API build without the route) gets a generic line. */
function photoErrorMessage(error: unknown): string {
  const n = normalizeApiError(error);
  if (n.kind === 'payload_too_large') return 'the photo is larger than 5 MB';
  if (n.kind === 'validation' && n.serverMessage) return n.serverMessage.replace(/\.$/, '');
  return 'please try again later';
}

interface JobRole { id: string; name: string }
interface VenueRoleRate { id: string; jobRoleId: string; payRatePence: number }

const VENUE_TYPES = ['hotel', 'restaurant', 'warehouse', 'event', 'other'];

const fmtMoney = (pence: number) => `£${(pence / 100).toFixed(2)}`;

const empty = {
  name: '',
  clientName: '',
  clientFirstName: '',
  clientLastName: '',
  type: 'hotel',
  line1: '',
  line2: '',
  state: '',
  country: '',
  city: '',
  postcode: '',
  instructions: '',
  breakPaid: false,
  defaultBreakMinutes: '',
  lat: '',
  lng: '',
  // The server's own default for a venue that has never set one.
  geofenceRadiusM: '200',
  enforceGeofence: false,
};

/**
 * Global create/edit-venue drawer — mounted once in Layout.tsx (never inside
 * Venues.tsx itself), same pattern as CreateUserModal/UserDetailPanel.
 * That placement isn't cosmetic: `RightSidePanel` is a push-layout flex
 * sibling of `.main-content` inside `.app-layout`'s row — nesting it inside
 * a page's own `.page` column instead (which is how this used to render,
 * along with the New Shift/Cancel Shift/Send Offer drawers) breaks that
 * layout contract and is why those drawers rendered on the left with the
 * rest of the page blanked out.
 *
 * Opened globally via:
 *   document.dispatchEvent(new CustomEvent('open-create-venue'))
 *   document.dispatchEvent(new CustomEvent('open-edit-venue', { detail: { venue } }))
 */
export default function CreateVenueDrawer() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [form, setForm] = useState({ ...empty });
  const [initialForm, setInitialForm] = useState({ ...empty });
  // Venue profile photo: the saved file id, plus what is STAGED in this drawer session. Staged changes are applied
  // only after the venue itself saves (a brand-new venue has no id to upload against yet), and Cancel discards them.
  const [photoFileId, setPhotoFileId] = useState<string | null>(null);
  const [pendingPhoto, setPendingPhoto] = useState<File | null>(null);
  const [pendingPhotoRemove, setPendingPhotoRemove] = useState(false);
  const resetPhoto = (saved: string | null) => {
    setPhotoFileId(saved);
    setPendingPhoto(null);
    setPendingPhotoRemove(false);
  };

  useEffect(() => {
    const handleCreate = () => {
      setEditId(null);
      setForm({ ...empty });
      setInitialForm({ ...empty });
      resetPhoto(null);
      setOpen(true);
    };
    const handleEdit = (e: Event) => {
      const venue = (e as CustomEvent).detail?.venue as Venue | undefined;
      if (!venue) return;
      const loaded = {
        name: venue.name,
        clientName: venue.clientName ?? '',
        clientFirstName: (venue.clientName ?? '').trim().split(/\s+/)[0] ?? '',
        clientLastName: (venue.clientName ?? '').trim().split(/\s+/).slice(1).join(' '),
        type: venue.type,
        line1: venue.address?.line1 ?? '',
        line2: venue.address?.line2 ?? '',
        state: venue.address?.state ?? '',
        country: venue.address?.country ?? '',
        city: venue.address?.city ?? '',
        postcode: venue.address?.postcode ?? '',
        instructions: venue.instructions ?? '',
        breakPaid: venue.breakPaid,
        defaultBreakMinutes: venue.defaultBreakMinutes != null ? String(venue.defaultBreakMinutes) : '',
        // Real stored values, never silently replaced with defaults on edit.
        lat: venue.lat != null ? String(venue.lat) : '',
        lng: venue.lng != null ? String(venue.lng) : '',
        geofenceRadiusM: venue.geofenceRadiusM != null ? String(venue.geofenceRadiusM) : '',
        enforceGeofence: venue.enforceGeofence === true,
      };
      setEditId(venue.id);
      setForm(loaded);
      setInitialForm(loaded);
      resetPhoto(venue.photoFileId ?? null);
      setOpen(true);
    };
    document.addEventListener('open-create-venue', handleCreate);
    document.addEventListener('open-edit-venue', handleEdit);
    return () => {
      document.removeEventListener('open-create-venue', handleCreate);
      document.removeEventListener('open-edit-venue', handleEdit);
    };
  }, []);

  /**
   * Applies the staged photo change to a SAVED venue. Never throws: the venue is already saved at this point, so a
   * photo failure (bad file, oversize, or a running API without the photo route) is reported with a toast and must not
   * turn the save into an error.
   */
  const applyPhoto = async (venueId: string): Promise<{ outcome: PhotoOutcome; fileId?: string | null }> => {
    try {
      if (pendingPhoto) {
        const data = new FormData();
        data.append('file', pendingPhoto);
        const res = await api.post<{ photoFileId: string }>(`/venues/${venueId}/photo`, data, { headers: { 'Content-Type': 'multipart/form-data' } });
        return { outcome: 'uploaded', fileId: res.data.photoFileId };
      }
      if (pendingPhotoRemove) {
        await api.delete(`/venues/${venueId}/photo`);
        return { outcome: 'removed', fileId: null };
      }
      return { outcome: 'none' };
    } catch (error) {
      // Partial success: say exactly what was saved and what was not, and keep it on screen until read.
      toast.error(`Venue saved, but the photo could not be ${pendingPhoto ? 'uploaded' : 'removed'}: ${photoErrorMessage(error)}.`, { persistent: true });
      return { outcome: 'failed' };
    }
  };

  // One save at a time: `isPending` re-renders a tick late, so a fast double-click could otherwise create two venues.
  const saveInFlight = useRef(false);
  const save = useMutation({
    onSettled: () => { saveInFlight.current = false; },
    mutationFn: async (body: typeof form) => {
      const payload = {
        name: body.name,
        clientName: body.clientName || undefined,
        type: body.type,
        address: { line1: body.line1, city: body.city, postcode: body.postcode, ...(body.line2 ? { line2: body.line2 } : {}), ...(body.state ? { state: body.state } : {}), ...(body.country ? { country: body.country } : {}) },
        instructions: body.instructions || undefined,
        breakPaid: body.breakPaid,
        defaultBreakMinutes: body.defaultBreakMinutes ? Number(body.defaultBreakMinutes) : undefined,
        ...buildGeofencePayload(body, !!editId),
      };
      const res = editId
        ? await api.patch<Venue>(`/venues/${editId}`, payload)
        : await api.post<Venue>('/venues', payload);
      const photo = await applyPhoto(res.data.id);
      return { data: res.data, photo };
    },
    onSuccess: ({ data, photo }, variables) => {
      if (editId) {
        // §4 normalised update: the saved venue shows at once in every cached venue list and picker, without refetching
        // them (shared/lib/query/normalized-cache.ts). A photo change made after the PATCH is reflected too.
        const photoFileId = photo.outcome === 'uploaded' || photo.outcome === 'removed' ? photo.fileId ?? null : data.photoFileId;
        updateRecordInCache(qc, 'venue', { ...data, photoFileId });
      } else {
        // A new venue: which list pages it belongs on is the server's decision (filters, sort, paging).
        qc.invalidateQueries({ queryKey: ['venues'] });
      }
      if (photo.outcome === 'uploaded' || photo.outcome === 'removed') resetPhoto(photo.fileId ?? null);
      else if (photo.outcome === 'none') resetPhoto(data.photoFileId ?? photoFileId);
      // Pay Details needs a real venueId to attach rates to — once a brand
      // new venue is created, drop straight into editing it (same drawer,
      // same open state) instead of closing, so the manager can add rates
      // immediately without a second "New venue" round-trip.
      if (!editId) {
        setEditId(data.id);
        setInitialForm(variables);
        if (photo.outcome !== 'failed') toast.success('Venue created. You can now add pay rates.');
      } else if (photo.outcome === 'failed') {
        // The venue saved but its photo did not: stay open with the staged photo kept, so it can be retried.
        setInitialForm(variables);
      } else {
        setOpen(false);
        setEditId(null);
        setForm({ ...empty });
        toast.success('Venue saved.');
      }
    },
  });
  const submitSave = () => {
    if (saveInFlight.current) return;
    saveInFlight.current = true;
    save.mutate(form);
  };

  // A previous save's server error must not greet the next open of the drawer.
  useEffect(() => { if (open) save.reset(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const jobRoles = useQuery({
    queryKey: ['job-roles'],
    queryFn: async () => { const { data } = await api.get<JobRole[]>('/job-roles'); return data; },
    enabled: open,
  });
  const roleRates = useQuery({
    queryKey: ['venue-role-rates', editId],
    queryFn: async () => { const { data } = await api.get<VenueRoleRate[]>(`/venues/${editId}/role-rates`); return data; },
    enabled: open && !!editId,
  });
  const [newRateRole, setNewRateRole] = useState('');
  const [newRateAmount, setNewRateAmount] = useState('');
  const addRoleRate = useMutation({
    mutationFn: () =>
      api.post(`/venues/${editId}/role-rates`, {
        jobRoleId: newRateRole,
        payRatePence: Math.round(parseFloat(newRateAmount) * 100),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['venue-role-rates', editId] });
      setNewRateRole('');
      setNewRateAmount('');
      toast.success('Pay rate added.');
    },
    // Was silent. The typed role and amount stay so the user can correct and retry.
    onError: (e) => { notifyApiError(e, { fallback: 'Could not add this pay rate. Please try again.' }); },
  });
  const removeRoleRate = useMutation({
    mutationFn: (rateId: string) => api.delete(`/venues/${editId}/role-rates/${rateId}`),
    onSuccess: () => { toast.success('Pay rate removed.'); },
    onError: (e) => { notifyApiError(e, { fallback: 'Could not remove this pay rate. Please try again.' }); },
    onSettled: () => qc.invalidateQueries({ queryKey: ['venue-role-rates', editId] }),
  });

  const geofenceErrors = validateGeofence(form);
  const hasGeofenceErrors = Object.keys(geofenceErrors).length > 0;
  const saveError = save.isError
    ? (() => {
        return getApiErrorMessage(save.error, 'Could not save this venue. Please try again.');
      })()
    : null;
  // Google Maps' "copy coordinates" gives "51.5074, -0.1278" — split it across both fields.
  const onLatPaste = (e: React.ClipboardEvent<HTMLInputElement>) => {
    const pair = parseCoordinatePair(e.clipboardData.getData('text'));
    if (!pair) return;
    e.preventDefault();
    setForm({ ...form, ...pair });
  };

  const f = (key: keyof typeof empty) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
    setForm({ ...form, [key]: e.target.value });

  return (
    <Drawer
      open={open}
      onClose={() => setOpen(false)}
      title={editId ? 'Edit venue' : 'Create venue'}
      loading={save.isPending}
      dirty={JSON.stringify(form) !== JSON.stringify(initialForm) || !!pendingPhoto || pendingPhotoRemove}
      footer={
        <>
          <button className="btn btn-outline" onClick={() => setOpen(false)} disabled={save.isPending}>Cancel</button>
          <button className="btn btn-dark" onClick={submitSave} disabled={save.isPending || !form.name || hasGeofenceErrors} aria-busy={save.isPending || undefined}>
            {save.isPending ? 'Saving…' : editId ? 'Save changes' : 'Create venue'}
          </button>
        </>
      }
    >
      <VenuePhotoField
        photoFileId={photoFileId}
        pendingFile={pendingPhoto}
        pendingRemove={pendingPhotoRemove}
        disabled={save.isPending}
        onSelect={(file) => { setPendingPhoto(file); setPendingPhotoRemove(false); }}
        onRemove={() => { setPendingPhoto(null); setPendingPhotoRemove(!!photoFileId); }}
      />
      <div className="field"><label>Venue name</label><input value={form.name} onChange={f('name')} /></div>
      <div className="field"><label htmlFor="venue-type">Type</label>
        <StaffSelect id="venue-type" label="Type" placeholder="Select type…" value={form.type} onChange={type => setForm(previous => ({ ...previous, type }))}
          options={VENUE_TYPES.map(value => ({ value, label: value === 'other' ? 'Custom type' : value[0].toUpperCase() + value.slice(1) }))} />
      </div>
      <AddressInput address={form.line1} address2={form.line2} city={form.city} state={form.state} postcode={form.postcode} country={form.country}
        onChange={address => setForm(previous => ({ ...previous, line1: address.address, line2: address.address2, city: address.city, state: address.state, postcode: address.postcode, country: address.country }))} />
      <div className="field"><label>Note</label><textarea value={form.instructions} onChange={f('instructions') as any} rows={3} placeholder="Entrance instructions, security access, meeting point, dress expectations…" /></div>

      <h4 style={{ margin: '16px 0 8px', fontSize: 13, fontWeight: 600 }}>Location &amp; Geofence</h4>
      <div className="form-grid">
        <div className="field">
          <label htmlFor="venue-lat">Latitude</label>
          <input
            id="venue-lat"
            inputMode="decimal"
            value={form.lat}
            onChange={f('lat')}
            onPaste={onLatPaste}
            placeholder="e.g. 51.5074"
            aria-invalid={!!geofenceErrors.lat}
          />
          {geofenceErrors.lat && <p className="field-hint" role="alert" style={{ color: 'var(--feedback-error)' }}>{geofenceErrors.lat}</p>}
        </div>
        <div className="field">
          <label htmlFor="venue-lng">Longitude</label>
          <input
            id="venue-lng"
            inputMode="decimal"
            value={form.lng}
            onChange={f('lng')}
            placeholder="e.g. -0.1278"
            aria-invalid={!!geofenceErrors.lng}
          />
          {geofenceErrors.lng && <p className="field-hint" role="alert" style={{ color: 'var(--feedback-error)' }}>{geofenceErrors.lng}</p>}
        </div>
      </div>
      <p className="field-hint" style={{ margin: '-6px 0 12px' }}>
        Right-click the venue location in Google Maps and copy the latitude and longitude. Pasting both numbers into Latitude fills both fields.
      </p>
      <div className="field" style={{ maxWidth: 200 }}>
        <label htmlFor="venue-radius">Geofence radius</label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <input
            id="venue-radius"
            inputMode="numeric"
            value={form.geofenceRadiusM}
            onChange={f('geofenceRadiusM')}
            placeholder="e.g. 100"
            aria-invalid={!!geofenceErrors.radius}
          />
          <span style={{ fontSize: 12, color: 'var(--font-secondary)' }}>metres</span>
        </div>
        {geofenceErrors.radius && <p className="field-hint" role="alert" style={{ color: 'var(--feedback-error)' }}>{geofenceErrors.radius}</p>}
      </div>
      <div className="field">
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--font-primary)', marginBottom: 0 }}>
          <input
            type="checkbox"
            role="switch"
            style={{ width: 'auto', height: 'auto' }}
            checked={form.enforceGeofence}
            onChange={(e) => setForm({ ...form, enforceGeofence: e.target.checked })}
          />
          Enforce geofence
        </label>
        <p className="field-hint">When on, Staff can only clock in or out inside the radius. Off by default.</p>
        {geofenceErrors.enforce && <p className="field-hint" role="alert" style={{ color: 'var(--feedback-error)' }}>{geofenceErrors.enforce}</p>}
      </div>

      <h4 style={{ margin: '16px 0 8px', fontSize: 13, fontWeight: 600 }}>Break Settings</h4>
      <div className="form-grid">
        <div className="field">
          <label>Default break minutes</label>
          <input type="number" min={0} step={5} value={form.defaultBreakMinutes} onChange={f('defaultBreakMinutes')} placeholder="e.g. 30" />
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, alignSelf: 'end', marginBottom: 8 }}>
          <input type="checkbox" checked={form.breakPaid} onChange={e => setForm({ ...form, breakPaid: e.target.checked })} />
          Paid
        </label>
      </div>

      {saveError && <p className="field-hint" role="alert" style={{ color: 'var(--feedback-error)', fontSize: 12 }}>{saveError}</p>}

      {editId && (
        <>
          <h4 style={{ margin: '16px 0 8px', fontSize: 13, fontWeight: 600 }}>Pay Details</h4>
          {roleRates.data?.map((rate) => {
            const role = jobRoles.data?.find((r) => r.id === rate.jobRoleId);
            return (
              <div key={rate.id} className="form-grid" style={{ alignItems: 'center', marginBottom: 6 }}>
                <span style={{ fontSize: 13 }}>{role?.name ?? 'Unknown role'}</span>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={{ fontSize: 13 }}>{fmtMoney(rate.payRatePence)}/h</span>
                  <button
                    type="button"
                    className="btn btn-outline"
                    style={{ padding: '2px 8px' }}
                    onClick={() => removeRoleRate.mutate(rate.id)}
                    disabled={removeRoleRate.isPending}
                  >
                    Remove
                  </button>
                </div>
              </div>
            );
          })}
          <div className="form-grid" style={{ alignItems: 'end' }}>
            <div className="field">
              <label>Role</label>
              <select value={newRateRole} onChange={(e) => setNewRateRole(e.target.value)}>
                <option value="">Select role…</option>
                {jobRoles.data?.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
              </select>
            </div>
            <div className="field">
              <label>Hourly rate (£)</label>
              <input type="number" step="0.01" min={0} value={newRateAmount} onChange={(e) => setNewRateAmount(e.target.value)} />
            </div>
          </div>
          <button
            type="button"
            className="btn btn-outline"
            style={{ marginTop: 8 }}
            onClick={() => addRoleRate.mutate()}
            disabled={!newRateRole || !newRateAmount || addRoleRate.isPending}
          >
            + Add another role rate
          </button>
        </>
      )}
    </Drawer>
  );
}
