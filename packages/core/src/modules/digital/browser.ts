// Browser-safe entry: pure types and constants only (no database, no domain
// index). Safe to import from the dashboard and from any domain.

/** One downloadable file a line received. */
export interface LineDownloadExtra {
  entitlementId: string;
  displayName: string;
  downloadCount: number;
  /** null = unlimited. */
  downloadLimit: number | null;
  /** Epoch seconds; null = never expires. */
  expiresAt: number | null;
  revoked: boolean;
}

/** One licence key a line received; the plaintext is only ever revealed by a POST. */
export interface LineLicenceKeyExtra {
  keyId: string;
  last4: string;
}

/** What a digital order line delivered (`extras.downloads` and `extras.licenceKeys`). */
export interface LineDigitalExtra {
  downloads: readonly LineDownloadExtra[];
  licenceKeys: readonly LineLicenceKeyExtra[];
}
