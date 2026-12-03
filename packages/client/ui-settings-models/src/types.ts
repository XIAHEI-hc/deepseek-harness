/** Models settings plugin configuration shared by the Host and Client faces; types only. */
import type { Volatile } from '@deepseek-ai/cordis'

/** Credential-onboarding choices; the browser receives them through its synced Config. */
export interface ModelsConfig {
  /** Offer the browser API-key step automatically when no native shell owns credential onboarding. */
  credentialOnboarding: Volatile<boolean>
  /**
   * Register the versioned preview notice in a browser client. A deployment whose own sign-in
   * flow announces the product stage, such as the W3 platform gateway, turns it off. Read when
   * the plugin applies; the native shell never registers the notice.
   */
  welcomeNotice: Volatile<boolean>
}
