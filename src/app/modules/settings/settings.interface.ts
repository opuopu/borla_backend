export interface IPublishSettingPayload {
  value: unknown;
  zoneId?: string;
  effectiveFrom?: string;
  reason: string;
}

export interface ISettingActor {
  userId: string;
  role: string;
}
