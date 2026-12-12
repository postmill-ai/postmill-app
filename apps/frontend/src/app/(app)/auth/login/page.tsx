export const dynamic = 'force-dynamic';
import { Login } from '@postmill-ai/frontend/components/auth/login';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `Postmill Login`,
  description: '',
};
export default async function Auth(params: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await params.searchParams;
  return <Login initialError={error} />;
}
