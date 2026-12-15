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
  },
}));
const pushed: string[] = [];
vi.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  useRouter: () => ({ push: (p: string) => pushed.push(p) }),
  useFocusEffect: () => {},
}));

import ProfileScreen from '../app/driver-setup/profile';
import VehiclesScreen from '../app/driver-setup/vehicles';
import AreasScreen from '../app/driver-setup/areas';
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
