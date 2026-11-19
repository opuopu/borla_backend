// MA-3d test helper: holds the RSA public key the mocked Apple JWKS returns.
let key = '';
export const setApplePublicKey = (pem: string) => {
  key = pem;
};
export const applePublicKey = () => key;
