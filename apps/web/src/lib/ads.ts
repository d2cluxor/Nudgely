import { metaGraphVersion } from '@nudgely/core';

/**
 * Facebook Login for Business for ads (Phase H1): a separate login configuration on the same
 * Meta app as Embedded Signup, asking for ads_management, ads_read, business_management,
 * pages_show_list, pages_read_engagement and pages_manage_ads (checked 2 Jan 2027:
 * developers.facebook.com/docs/permissions; App Review must still grant them).
 * Null when not set up; the settings page then offers the WhatsApp connection or a test account.
 */
export function adsLoginConfig(): {
  appId: string;
  configId: string;
  graphVersion: string;
  sdkUrl: string;
} | null {
  const appId = process.env.META_APP_ID;
  const configId = process.env.META_ADS_CONFIG_ID;
  if (!appId || !configId || !process.env.META_APP_SECRET) return null;
  return {
    appId,
    configId,
    graphVersion: metaGraphVersion(process.env.META_GRAPH_VERSION),
    sdkUrl: process.env.META_SDK_URL || 'https://connect.facebook.net/en_US/sdk.js',
  };
}
