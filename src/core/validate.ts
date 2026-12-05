const NAME_PART = /^[a-z0-9~-][a-z0-9-._~]*$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

export function isValidName(name: string): boolean {
  if (name.length === 0 || name.length > 214) return false;
  if (!name.startsWith('@')) return NAME_PART.test(name);
  const parts = name.slice(1).split('/');
  return parts.length === 2 && parts.every((p) => NAME_PART.test(p));
}

export function isValidVersion(version: string): boolean {
  return version.length <= 256 && SEMVER.test(version);
}

export function encodeName(name: string): string {
  return name.replace('/', '%2f');
}
