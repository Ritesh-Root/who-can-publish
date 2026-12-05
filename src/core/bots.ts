// Name-based guess only: an account named like a bot may still be a person, and a bot may not be named like one.
export function looksLikeBot(account: string): boolean {
  return /(^|[-_.])bot($|[-_.])|\[bot\]$/i.test(account);
}
