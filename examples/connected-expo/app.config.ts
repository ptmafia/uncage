/**
 * Everything that depends on where the app is pointed (read at `expo start` / EAS build time):
 *
 * - `EXPO_PUBLIC_HUB_URL` — the website (connected-demo), e.g. `http://192.168.1.20:3200` in Expo Go
 *   or `https://demo.example.com` for a build. A plain-http LAN host turns on cleartext traffic for
 *   Android development builds.
 * - `ANDROID_PACKAGE` / `IOS_BUNDLE_ID` — the app ids (defaults below; use your own for a build).
 * - `EAS_PROJECT_ID` — the EAS project (`eas init` prints it); needed for push tokens.
 * - `GOOGLE_SERVICES_JSON` — path to Firebase's `google-services.json` (FCM, Android push); defaults
 *   to `./google-services.json` when that file exists (git-ignored). On EAS, a file environment variable.
 * - `APPLE_TEAM_ID` — the Apple team for iOS builds (push needs a paid Apple Developer account).
 *
 * 1.0 has no app links: computers connect from the computer itself (`uncage connect <site>`), so the
 * 0.4 `/device` link into this app is gone.
 */
import { existsSync } from 'node:fs';
import type { ConfigContext, ExpoConfig } from 'expo/config';

const DEFAULT_ID = 'dev.uncage.connectedexpo';

function hubUrl(): URL | undefined {
  const raw = process.env.EXPO_PUBLIC_HUB_URL?.trim();
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {
    // reported below
  }
  console.warn(`EXPO_PUBLIC_HUB_URL is not an http(s) URL: ${raw}. The app will show "No website configured".`);
  return undefined;
}

/** Loopback, private LAN (RFC 1918, link-local, IPv6 ULA) or `.local` hosts: where plain http is acceptable. */
export function isPrivateHost(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true;
  const ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!ip) return false;
  const [a, b] = [Number(ip[1]), Number(ip[2])];
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

export default ({ config }: ConfigContext): ExpoConfig => {
  const url = hubUrl();
  const https = url?.protocol === 'https:';
  const androidPackage = process.env.ANDROID_PACKAGE?.trim() || DEFAULT_ID;
  const bundleId = process.env.IOS_BUNDLE_ID?.trim() || DEFAULT_ID;
  const projectId = process.env.EAS_PROJECT_ID?.trim();
  const appleTeamId = process.env.APPLE_TEAM_ID?.trim();
  const googleServicesFile =
    process.env.GOOGLE_SERVICES_JSON?.trim() || (existsSync('./google-services.json') ? './google-services.json' : undefined);

  const plugins: ExpoConfig['plugins'] = [...(config.plugins ?? [])];
  // A plain-http site on the LAN (the Mac running connected-demo) needs cleartext traffic in a
  // development build. Public http hosts do not get it: use https there.
  if (url && !https) {
    if (isPrivateHost(url.hostname)) plugins.push(['expo-build-properties', { android: { usesCleartextTraffic: true } }]);
    else console.warn(`EXPO_PUBLIC_HUB_URL uses plain http on a public host (${url.hostname}); Android builds will refuse it. Use https.`);
  }

  return {
    ...config,
    name: config.name ?? 'Uncage Demo',
    slug: config.slug ?? 'uncage-connected-expo',
    ios: {
      ...config.ios,
      bundleIdentifier: bundleId,
      ...(appleTeamId ? { appleTeamId } : {}),
    },
    android: {
      ...config.android,
      package: androidPackage,
      ...(googleServicesFile ? { googleServicesFile } : {}),
    },
    plugins,
    extra: {
      ...config.extra,
      ...(projectId ? { eas: { projectId } } : {}),
    },
  };
};
