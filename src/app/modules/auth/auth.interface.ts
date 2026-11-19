export type QueryObject = {
  [key: string]: any;
};

export type ISignup = {
  name: string;
  email?: string;
  phoneNumber?: string;
  role?: 'user' | 'institute' | 'rider';
  location?: {
    type: 'Point';
    coordinates: [number, number];
  };
  locationName?: string;
  dateOfBirth?: string;
  ghanaCardId?: string[]; // Array of image URLs
  tricycleLicense?: string[];
  sanitationPermit?: string[];
  wasteCapacity?: number;
  safetyToolkitAccepted?: boolean;
  password: string;
  confirmPassword: string;
  referralCode?: string;
};

export type ILogin = {
  email?: string;
  phoneNumber?: string;
  password: string;
};
export type IChangePassword = {
  oldPassword: string;
  newPassword: string;
  confirmPassword: string;
};
export type IResetPassword = {
  newPassword: string;
  confirmPassword: string;
};

export interface IJwtPayload {
  userId: string;
  role: string;
}

export interface JwtPayload {
  userId: string;
  role: string;
}

// MA-3d: the client sends only the provider token; identity is read from it.
export type IGoogleAuth = {
  idToken: string;
  role?: 'user' | 'rider';
};

export type IAppleAuth = {
  identityToken: string;
  // Raw nonce; Apple's token carries its SHA-256 hex.
  nonce: string;
  role?: 'user' | 'rider';
  // Apple shares the name only on the first sign-in, outside the token.
  name?: string;
};
