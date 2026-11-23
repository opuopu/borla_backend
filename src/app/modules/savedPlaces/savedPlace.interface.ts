export type SavedPlaceType = 'home' | 'office' | 'shop' | 'hotel' | 'other';

export interface ICreateSavedPlace {
  placeType: SavedPlaceType;
  placeTitle: string;
  placeName: string;
  address: string;
  latitude: number;
  longitude: number;
  gateNote?: string | null;
}

export interface IUpdateSavedPlace {
  placeType?: SavedPlaceType;
  placeTitle?: string;
  placeName?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  gateNote?: string | null;
}
