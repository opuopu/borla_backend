export const USER_ROLE = {
  super_admin: 'super_admin',
  sub_admin: 'sub_admin',
  admin: 'admin',
  user: 'user',
  institute: 'institute',
  rider: 'rider',
  vendor: 'vendor',
};

// Any back-office staff account (dashboard).
export const ADMIN_ROLES = [
  USER_ROLE.admin,
  USER_ROLE.sub_admin,
  USER_ROLE.super_admin,
];

// Staff allowed to move money (refunds) until the Finance roles and
// maker-checker exist (CD-15, CD-42). sub_admin is excluded because its
// accountType is not enforced yet.
export const MONEY_ADMIN_ROLES = [
  USER_ROLE.admin,
  USER_ROLE.super_admin,
];

// Every signed-in account.
export const ALL_ROLES = [
  ...ADMIN_ROLES,
  USER_ROLE.user,
  USER_ROLE.institute,
  USER_ROLE.rider,
];

export const gender =['Male', 'Female', 'Others'];
export const Role = [
  'admin',
  'super_admin',
  'sub_admin',
  'user',
  'institute',
  'vendor',
  'rider',
];

export const userSearchableFields = ['shopId', 'email'];

// enum USER_STATUS {
//   active
//   blocked
// }
