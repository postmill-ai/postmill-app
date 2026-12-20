// Placeholder addresses are minted for provider identities that expose no real
// inbox: `<id>@<provider>.login.postmill.local` (Facebook/X) and the wallet /
// Farcaster synthetic ids (which contain no `@` at all). They can never be
// emailed, so they can never be verified.
export function isPlaceholderLoginEmail(
  email: string | null | undefined
): boolean {
  if (!email) {
    return true;
  }
  const normalized = email.trim().toLowerCase();
  return (
    !normalized.includes('@') || normalized.endsWith('.login.postmill.local')
  );
}

// A provider-asserted address is proof only when the provider itself supplied
// the address (not the user-typed fallback for an email-less provider) and
// marked it verified. Our synthetic placeholders are never proof.
export function isProviderVerifiedEmail(
  email: string | null | undefined,
  emailVerified: boolean | undefined
): boolean {
  return Boolean(email && emailVerified && !isPlaceholderLoginEmail(email));
}
