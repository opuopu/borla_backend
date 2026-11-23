export interface ICreateBooking {
  wasteCategory: 'organic' | 'metal' | 'plastic' | 'general' | 'paper';
  wasteImages: string[];
  // MA-1b: legacy bin/kg fields are optional; the server fills them.
  binSize?: string;
  binQuantity?: number;
  // P1-PRC-1: standard bags (RN app). Legacy clients omit it: binQuantity.
  bagCount?: number;
  wasteSize?: number;
  pickupLatitude: number;
  pickupLongitude: number;
  pickupAddress: string;
  // MA-8b2 (CD-105): private directions for the assigned rider.
  gateNote?: string | null;
  dropoffLatitude?: number;
  dropoffLongitude?: number;
  dropoffAddress?: string;
  vehicleType?: string;
  estimatedDistance?: number;
  estimatedTime?: string;
  paymentMethod: 'hubtel' | 'cash';
  price?: number;
  neighbours?: Array<{
    name: string;
    amount: number;
  }>;
  // Scheduling
  isScheduled?: boolean;
  scheduledFor?: string | Date; // ISO date string or Date object
  scheduledDate?: string; // "today", "tomorrow", or specific date
}

export interface IUpdateBookingStatus {
  status: 'accepted' | 'in_progress' | 'completed' | 'cancelled';
}

export interface IGetBookingsQuery {
  status?: string;
  page?: number;
  limit?: number;
  latitude?: number;
  longitude?: number;
  radius?: number; // in km
  populateUser?: boolean | string;
}
