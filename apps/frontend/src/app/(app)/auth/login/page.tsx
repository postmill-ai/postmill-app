import { brand } from '@postmill-ai/helpers/brand';
export const dynamic = 'force-dynamic';
import { Login } from '@postmill-ai/frontend/components/auth/login';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `${brand.name} Login`,
  description: '',
};
export default async function Auth() {
  return <Login />;
}
