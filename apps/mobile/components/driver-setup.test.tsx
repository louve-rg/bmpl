import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Sent = { method: string; path: string; body?: unknown };
const sent: Sent[] = [];
let routes: Record<string, unknown> = {};
let refusal: Error | null = null;

function write(method: string) {
  return async (path: string, body?: unknown) => {
    sent.push({ method, path, body });
    if (refusal) throw refusal;
    return {};
  };
}
vi.mock('../lib/api', () => ({
  mobileApi: {
    get: async (path: string) => {
      const r = routes[path];
      if (r === undefined) throw new Error(`unmocked GET ${path}`);
      if (r instanceof Error) throw r;
      return r;
    },
    put: write('PUT'),
    patch: write('PATCH'),
    post: write('POST'),
    delete: write('DELETE'),
    upload: async (path: string, _body: unknown, type: string) => {
      if (uploadRefusal) throw uploadRefusal;
      uploads.push({ path, type });
      return { key: `key-${uploads.length}` };
    },
  },
}));
const pushed: string[] = [];
let roles: Array<{ roleCode: string; status: string; label: string; isSelectable: boolean }> = [];
vi.mock('../lib/auth-context', () => ({
  useAuth: () => ({ me: { id: 'u1', firstName: 'Ana', lastName: 'Cruz', email: 'ana@example.test', activeRole: 'CUSTOMER', roles }, switchRole: async () => {}, signOut: async () => {} }),
}));
let picked: unknown = null;
const uploads: Array<{ path: string; type: string }> = [];
let uploadRefusal: Error | null = null;
const asset = () => (picked ? { canceled: false, assets: [picked] } : { canceled: true, assets: null });
vi.mock('expo-document-picker', () => ({ getDocumentAsync: async () => asset() }));
vi.mock('expo-image-picker', () => ({ MediaTypeOptions: { Images: 'Images' }, launchImageLibraryAsync: async () => asset() }));
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
  useFocusEffect: () => {},
}));

import ProfileScreen from '../app/driver-setup/profile';
import VehiclesScreen from '../app/driver-setup/vehicles';
import AreasScreen from '../app/driver-setup/areas';
import ApplyScreen from '../app/driver-setup/apply';
import Account from '../app/(tabs)/account';
import { DriverEligibility } from './driver-eligibility';

const profile = {
  legalName: 'Ana Cruz', displayName: 'Ana', phone: '6001234', homeDistrict: 'BELIZE', homeAddress: null,
  emergencyContactName: null, emergencyContactPhone: null, licenceNumber: 'L-1', licenceExpiry: '2026-01-05T00:00:00.000Z',
  licenceExpiryStatus: 'EXPIRED', vehicleOwnership: 'OWNED', termsAccepted: true, applicantNotes: null,
};
const vehicle = {
  id: 'v1', type: 'CAR', make: 'Toyota', model: 'Hilux', year: 2018, color: null, licencePlate: 'BZ-1',
  registrationNumber: 'R-1', registrationExpiry: '2027-03-01T00:00:00.000Z', registrationExpiryStatus: 'VALID',
  insuranceProvider: null, insurancePolicyNumber: null, insuranceExpiry: null, insuranceExpiryStatus: null,
  isActive: true, isPrimary: true, approvalStatus: 'REJECTED', rejectionReason: 'Insurance missing',
};

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (label: string) => fireEvent.click(screen.getByText(label));

beforeEach(() => {
  cleanup();
  sent.length = 0;
  pushed.length = 0;
  refusal = null;
  routes = {};
  picked = null;
  uploads.length = 0;
  uploadRefusal = null;
  vi.stubGlobal('fetch', async () => ({ blob: async () => new Blob(['x']) }));
});

describe('driver details', () => {
  it('sends only what changed, so a licence renewal touches nothing else', async () => {
    routes['/driver/profile'] = profile;
    render(<ProfileScreen />);
    await screen.findByLabelText('Licence expiry (YYYY-MM-DD)');
    type('Licence expiry (YYYY-MM-DD)', '2028-01-05');
    press('Save details');
    await screen.findByText('Saved.');
    expect(sent).toEqual([{ method: 'PATCH', path: '/driver/profile', body: { licenceExpiry: '2028-01-05' } }]);
  });

  it('a person with no driver profile yet creates one with the whole form', async () => {
    routes['/driver/profile'] = null;
    render(<ProfileScreen />);
    await screen.findByLabelText('Legal name');
    type('Legal name', ' Ana Cruz ');
    type('Display name', 'Ana');
    type('Phone', '6001234');
    type('Licence number', 'L-1');
    type('Licence expiry (YYYY-MM-DD)', '2028-01-05');
    press('I accept the driver terms and conditions');
    press('Save details');
    await screen.findByText('Saved.');
    expect(sent).toEqual([
      { method: 'PUT', path: '/driver/profile', body: { legalName: 'Ana Cruz', displayName: 'Ana', phone: '6001234', homeDistrict: 'BELIZE', licenceNumber: 'L-1', licenceExpiry: '2028-01-05', vehicleOwnership: 'NONE', termsAccepted: true } },
    ]);
  });

  it('a refusal is shown in the server’s words and nothing claims to be saved', async () => {
    routes['/driver/profile'] = profile;
    refusal = new Error('Phone is too short.');
    render(<ProfileScreen />);
    await screen.findByLabelText('Phone');
    type('Phone', '1');
    press('Save details');
    await screen.findByText('Phone is too short.');
    expect(screen.queryByText('Saved.')).toBeNull();
  });
});

describe('driver vehicles', () => {
  it('shows the review decision and reason, and an edit sends only the changed field', async () => {
    routes['/driver/vehicles'] = [vehicle];
    render(<VehiclesScreen />);
    await screen.findByText('2018 Toyota Hilux');
    screen.getByText('Rejected: Insurance missing');
    press('Edit');
    type('Insurance expiry (YYYY-MM-DD)', '2027-06-30');
    press('Save vehicle');
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', path: '/driver/vehicles/v1', body: { insuranceExpiry: '2027-06-30' } }]));
  });

  it('adds a vehicle without inventing any optional field', async () => {
    routes['/driver/vehicles'] = [];
    render(<VehiclesScreen />);
    await screen.findByText('Add vehicle');
    press('Add vehicle');
    type('Make', 'Honda');
    type('Model', 'Wave');
    type('Licence plate', 'BZ-2');
    fireEvent.click(screen.getByLabelText('Type: Motorcycle'));
    press('Save vehicle');
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: '/driver/vehicles', body: { type: 'MOTORCYCLE', make: 'Honda', model: 'Wave', licencePlate: 'BZ-2' } }]));
  });

  it('deletes only after a second, explicit tap', async () => {
    routes['/driver/vehicles'] = [vehicle];
    render(<VehiclesScreen />);
    await screen.findByText('2018 Toyota Hilux');
    press('Delete');
    expect(sent).toEqual([]);
    press('Delete this vehicle');
    await waitFor(() => expect(sent).toEqual([{ method: 'DELETE', path: '/driver/vehicles/v1', body: undefined }]));
  });
});

describe('areas covered', () => {
  const dashboard = { serviceAreas: [{ district: 'BELIZE', isActive: true, cities: [{ city: 'Ladyville', isActive: true }] }] };

  it('saves the districts ticked, keeping the ones already covered', async () => {
    routes['/driver/dashboard'] = dashboard;
    render(<AreasScreen />);
    await screen.findByLabelText('District: Belize');
    press('Cayo');
    press('Save districts');
    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', path: '/driver/service-areas', body: { districts: ['BELIZE', 'CAYO'] } }]));
  });

  it('offers only the towns the server lists, and saves the choice for that district', async () => {
    routes['/driver/dashboard'] = dashboard;
    routes['/driver/service-areas/BELIZE/cities'] = { cities: ['Belize City'] };
    render(<AreasScreen />);
    await screen.findByLabelText('District: Belize');
    press('Choose towns in Belize');
    await screen.findByText('Belize City');
    screen.getByLabelText('Ladyville'); // saved, no longer listed: still there to untick
    press('Belize City');
    press('Save towns in Belize');
    await waitFor(() => expect(sent).toEqual([{ method: 'PUT', path: '/driver/service-areas/BELIZE/cities', body: { cities: ['Ladyville', 'Belize City'] } }]));
  });

  it('a town list that fails to load is an error with a retry, never "no towns"', async () => {
    routes['/driver/dashboard'] = dashboard;
    routes['/driver/service-areas/BELIZE/cities'] = new Error('Start your driver application first.');
    render(<AreasScreen />);
    await screen.findByLabelText('District: Belize');
    press('Choose towns in Belize');
    await screen.findByText('Start your driver application first.');
    expect(screen.queryByText('Save towns in Belize')).toBeNull();
  });
});

describe('eligibility offers a way to fix what it can', () => {
  const view = (codes: string[]) => ({ eligible: false, reasons: codes, reasonDetails: codes.map((code) => ({ code, message: code })) });

  it('links each fixable reason to its screen, and offers nothing for one the phone cannot fix', async () => {
    routes['/driver/eligibility'] = view(['LICENCE_EXPIRED', 'NO_APPROVED_VEHICLE', 'NO_SERVICE_AREAS', 'ROLE_SUSPENDED']);
    render(<DriverEligibility />);
    await screen.findByText('• ROLE_SUSPENDED');
    press('Update licence');
    press('Update vehicles');
    press('Choose areas');
    expect(pushed).toEqual(['/driver-setup/profile', '/driver-setup/vehicles', '/driver-setup/areas']);
    expect(screen.getAllByRole('button')).toHaveLength(3);
  });
});

const DOCS = ['Government-issued ID', "Driver's licence"];
const applicable = (o: Record<string, unknown> = {}) => [{ roleCode: 'DELIVERY_DRIVER', label: 'Delivery Driver', requiredDocuments: DOCS, status: null, canApply: true, ...o }];
const pdf = { uri: 'file:///id.pdf', name: 'id.pdf', mimeType: 'application/pdf', size: 1000 };
const attach = async (doc: string) => {
  fireEvent.click(screen.getByLabelText(`Choose a file: ${doc}`));
  await screen.findByText(`Attached for ${doc}: id.pdf`);
};

describe('driver application', () => {
  beforeEach(() => {
    routes['/roles/applicable'] = applicable();
    routes['/roles/applications'] = [];
    picked = pdf;
  });

  it('uploads each required document and submits their keys', async () => {
    render(<ApplyScreen />);
    await screen.findByText("Driver's licence");
    screen.getByText('Each file: PDF, JPEG, PNG, WebP or HEIC, up to 10 MB.');
    await attach(DOCS[0]!);
    await attach(DOCS[1]!);
    press('Submit application');
    await screen.findByText('Your application was submitted for review.');
    expect(uploads).toEqual(DOCS.map(() => ({ path: '/roles/applications/DELIVERY_DRIVER/documents/upload?filename=id.pdf', type: 'application/pdf' })));
    expect(sent).toEqual([{ method: 'POST', path: '/roles/applications', body: { roleCode: 'DELIVERY_DRIVER', documentKeys: ['key-1', 'key-2'] } }]);
  });

  it('a missing document stops it before anything is sent', async () => {
    render(<ApplyScreen />);
    await screen.findByText("Driver's licence");
    await attach(DOCS[0]!);
    press('Submit application');
    await screen.findByText("Still to attach: Driver's licence.");
    expect(uploads).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a refused upload names the document, shows the server’s words and submits nothing', async () => {
    render(<ApplyScreen />);
    await screen.findByText("Driver's licence");
    await attach(DOCS[0]!);
    await attach(DOCS[1]!);
    uploadRefusal = new Error('Unsupported document type. Use PDF, JPEG, PNG, WebP, or HEIC.');
    press('Submit application');
    await screen.findByText('Government-issued ID was not uploaded: Unsupported document type. Use PDF, JPEG, PNG, WebP, or HEIC. Your application has not been submitted.');
    expect(sent).toEqual([]);
  });

  it('a file over the limit is refused on the phone, out loud', async () => {
    picked = { ...pdf, size: 10 * 1024 * 1024 + 1 };
    render(<ApplyScreen />);
    await screen.findByText("Driver's licence");
    fireEvent.click(screen.getByLabelText(`Choose a file: ${DOCS[0]}`));
    await screen.findByText('id.pdf is too large. Use PDF, JPEG, PNG, WebP or HEIC, up to 10 MB.');
    expect(screen.queryByText(`Attached for ${DOCS[0]}: id.pdf`)).toBeNull();
  });

  it('answers a request for more information with a reply and an optional file', async () => {
    routes['/roles/applicable'] = applicable({ status: 'PENDING', canApply: false });
    routes['/roles/applications'] = [{ id: 'a1', roleCode: 'DELIVERY_DRIVER', status: 'MORE_INFO_REQUIRED', reviews: [{ note: 'Licence photo is blurry' }] }];
    render(<ApplyScreen />);
    await screen.findByText('Reviewer: Licence photo is blurry');
    type('Your reply to the reviewer', 'Here is a clearer one');
    press('Send reply');
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: '/roles/applications/a1/more-info', body: { message: 'Here is a clearer one', documentKeys: [] } }]));
  });
});

describe('photos', () => {
  const jpg = { uri: 'file:///me.jpg', fileName: 'me.jpg', mimeType: 'image/jpeg', fileSize: 1000 };

  it('a profile photo is uploaded and attached to the profile', async () => {
    routes['/driver/profile'] = profile;
    picked = jpg;
    render(<ProfileScreen />);
    await screen.findByText('Add profile photo');
    press('Add profile photo');
    await screen.findByText('Profile photo saved.');
    expect(uploads[0]!.path).toBe('/driver/profile/photo/upload?filename=me.jpg');
    expect(sent).toEqual([{ method: 'PATCH', path: '/driver/profile', body: { profilePhotoKey: 'key-1' } }]);
  });

  it('a HEIC photo is refused out loud, because the photo routes do not take it', async () => {
    routes['/driver/profile'] = profile;
    picked = { ...jpg, fileName: 'me.heic', mimeType: 'image/heic' };
    render(<ProfileScreen />);
    await screen.findByText('Add profile photo');
    press('Add profile photo');
    await screen.findByText('me.heic is not a supported type. Use JPEG, PNG or WebP, up to 8 MB.');
    expect(uploads).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('a vehicle photo goes with the next save, with a warning that it replaces what is on file', async () => {
    routes['/driver/vehicles'] = [vehicle];
    picked = jpg;
    render(<VehiclesScreen />);
    await screen.findByText('2018 Toyota Hilux');
    press('Edit');
    screen.getByText(/New photos replace the ones on file\./);
    press('Add vehicle photo');
    await screen.findByText(/1 ready to save/);
    press('Save vehicle');
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', path: '/driver/vehicles/v1', body: { photoKeys: ['key-1'] } }]));
  });
});

describe('where an applicant starts', () => {
  const role = (roleCode: string) => ({ roleCode, status: 'APPROVED', label: roleCode, isSelectable: true });

  it('Account offers the application to someone who is not a driver, and not to an approved driver', () => {
    roles = [role('CUSTOMER')];
    render(<Account />);
    press('Deliver with BML');
    expect(pushed).toEqual(['/driver-setup/apply']);
    cleanup();
    roles = [role('CUSTOMER'), role('DELIVERY_DRIVER')];
    render(<Account />);
    expect(screen.queryByText('Deliver with BML')).toBeNull();
  });
});
