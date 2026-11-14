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

export interface IPublishSettingOptions {
  /** Refuse unless the newest stored version is this one (0 = none yet). */
  expectedVersion?: number;
  approvalRequestId?: string;
  proposedById?: string;
}
