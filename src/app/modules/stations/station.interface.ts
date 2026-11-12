export interface ICreateStation {
  zoneId: string;
  name: string;
  address: string;
  location: {
    type: 'Point';
    coordinates: [number, number]; // [longitude, latitude]
  };
  geofenceRadiusM?: number;
}

export interface IUpdateStation {
  name?: string;
  address?: string;
  location?: {
    type: 'Point';
    coordinates: [number, number];
  };
  geofenceRadiusM?: number | null;
}

export interface IStationQuery {
  zoneId?: string;
  searchTerm?: string;
  page?: number;
  limit?: number;
}
