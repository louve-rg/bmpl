import type { ApiClient } from './http';
import type { District, VehicleOwnership, VehicleType } from '@bmpl/shared';

/** The fields of GET /driver/profile the phone edits. Dates arrive as ISO date-times. */
export interface DriverDetails {
  legalName: string;
  displayName: string;
  phone: string;
  homeDistrict: District;
  homeAddress: string | null;
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  licenceNumber: string;
  licenceExpiry: string | null;
  vehicleOwnership: VehicleOwnership;
  termsAccepted: boolean;
  hasProfilePhoto?: boolean;
}

export interface Vehicle {
  id: string;
  type: VehicleType;
  make: string;
  model: string;
  year: number | null;
  color: string | null;
  licencePlate: string;
  registrationNumber: string | null;
  registrationExpiry: string | null;
  insuranceProvider: string | null;
  insurancePolicyNumber: string | null;
  insuranceExpiry: string | null;
  isActive: boolean;
  isPrimary: boolean;
  approvalStatus: string;
  rejectionReason: string | null;
}

export interface ServiceArea {
  district: District;
  isActive: boolean;
  cities?: Array<{ city: string; isActive: boolean }>;
}

export function driverAccountApi(api: Pick<ApiClient, 'get' | 'post' | 'put' | 'patch' | 'delete'>) {
  return {
    details: () => api.get<DriverDetails | null>('/driver/profile'),
    createDetails: (body: Record<string, unknown>) => api.put('/driver/profile', body),
    updateDetails: (body: Record<string, unknown>) => api.patch('/driver/profile', body),
    vehicles: () => api.get<Vehicle[]>('/driver/vehicles'),
    addVehicle: (body: Record<string, unknown>) => api.post('/driver/vehicles', body),
    updateVehicle: (id: string, body: Record<string, unknown>) => api.patch(`/driver/vehicles/${id}`, body),
    deleteVehicle: (id: string) => api.delete(`/driver/vehicles/${id}`),
    serviceAreas: async () => (await api.get<{ serviceAreas: ServiceArea[] }>('/driver/dashboard')).serviceAreas,
    setDistricts: (districts: District[]) => api.put('/driver/service-areas', { districts }),
    towns: (district: District) => api.get<{ cities: string[] }>(`/driver/service-areas/${district}/cities`),
    setTowns: (district: District, cities: string[]) => api.put(`/driver/service-areas/${district}/cities`, { cities }),
  };
}

/** The date part the server sent, for a YYYY-MM-DD field. */
export const dateField = (iso: string | null | undefined): string => (iso ? iso.slice(0, 10) : '');

/**
 * What to send: trimmed text, and — when editing — only the fields that changed. That matters:
 * the API sends a vehicle back for review when its plate or document fields are sent, changed
 * or not. A blank optional field is left out when creating; blanking one that had a value is
 * sent as "" for text and left out for dates and numbers, which have no empty form.
 */
export function changedFields(
  next: Record<string, string | boolean>,
  before: Record<string, string | boolean> | null,
  noEmptyForm: readonly string[] = [],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, raw] of Object.entries(next)) {
    const value = typeof raw === 'string' ? raw.trim() : raw;
    if (before && value === before[key]) continue;
    if (value === '' && (!before || noEmptyForm.includes(key))) continue;
    out[key] = value;
  }
  return out;
}
