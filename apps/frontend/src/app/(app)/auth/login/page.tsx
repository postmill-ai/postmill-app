export const dynamic = 'force-dynamic';
import { Login } from '@postmill-ai/frontend/components/auth/login';
import { Metadata } from 'next';
import { sameOriginPath } from '@postmill-ai/frontend/lib/return-url';
export const metadata: Metadata = {
  title: `Postmill Login`,
  description: '',
};
export default async function Auth(params: {
  searchParams: Promise<{ error?: string; returnUrl?: string }>;
}) {
  const { error, returnUrl } = await params.searchParams;
  return (
    <Login initialError={error} returnUrl={sameOriginPath(returnUrl)} />
  );
}
