import { brand } from '@postmill-ai/helpers/brand';
export const dynamic = 'force-dynamic';
import { Metadata } from 'next';
import { AfterActivate } from '@postmill-ai/frontend/components/auth/after.activate';
export const metadata: Metadata = {
  title: `${brand.name} - Activate your account`,
  description: '',
};
export default async function Auth() {
  return <AfterActivate />;
}
