export const dynamic = 'force-dynamic';
import { Login } from '@postmill-ai/frontend/components/auth/login';
import { Metadata } from 'next';
import { sameOriginPath } from '@postmill-ai/frontend/lib/return-url';
export const metadata: Metadata = {
  title: `Postmill Login`,
  description: '',
};
export default async function Auth(params: {
  searchParams: Promise<{
    error?: string | string[];
    returnUrl?: string | string[];
  }>;
}) {
  const { error, returnUrl } = await params.searchParams;
  return (
    <Login
      initialError={typeof error === 'string' ? error : undefined}
      returnUrl={sameOriginPath(
        typeof returnUrl === 'string' ? returnUrl : undefined
      )}
    />
  );
}
