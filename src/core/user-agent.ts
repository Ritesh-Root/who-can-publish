const REPO = 'https://github.com/Ritesh-Root/who-can-publish';

/** The one User-Agent every outbound registry request sends: the CLI, the server and the scripts. */
export function userAgent(version: string): string {
  return `who-can-publish/${version} (+${REPO})`;
}
