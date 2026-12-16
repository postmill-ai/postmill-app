import { brand } from '@postmill-ai/helpers/brand';
export const dynamic = 'force-dynamic';
import { Forgot } from '@postmill-ai/frontend/components/auth/forgot';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `${brand.name} Forgot Password`,
  description: '',
};
export default async function Auth() {
  return <Forgot />;
}
