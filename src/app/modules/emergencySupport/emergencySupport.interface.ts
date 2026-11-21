export interface IEmergencyLocation {
  type: 'Point';
  coordinates: [number, number];
}

// MA-5d2: optional incident type sent by the app.
export const EMERGENCY_CATEGORIES = [
  'accident',
  'harassment',
  'unsafe_driving',
  'other',
] as const;
export type EmergencyCategory = (typeof EMERGENCY_CATEGORIES)[number];

export interface ICreateEmergencySupport {
  phoneNumber?: string;
  location: IEmergencyLocation;
  locationAddress?: string;
  images: string[];
  description?: string;
  category?: EmergencyCategory;
  bookingId?: string;
}

export interface IEmergencySupportQuery {
  page?: number;
  limit?: number;
  status?: 'pending' | 'resolved';
}

export interface IUpdateEmergencySupportStatus {
  status: 'pending' | 'resolved';
}
