export const ALLOWED_BOOKING_STATUSES_FOR_CHAT: string[] = [
  'accepted',
  'arrived_pickup',
  'garbage_ready',
  'garbage_collected',
  'payment_collected',
  'heading_to_station',
  'in_progress',
  'arrived_dropoff',
  'awaiting_payment',
  'completed',
];

// MA-1z: a finished job keeps its chat history readable but refuses new sends.
export const FINAL_BOOKING_STATUSES_FOR_CHAT: string[] = ['completed', 'cancelled'];
