import { brand } from '@postmill-ai/helpers/brand';
import { LifetimeDeal } from '@postmill-ai/frontend/components/billing/lifetime.deal';
export const dynamic = 'force-dynamic';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `${brand.name} Lifetime deal`,
  description: '',
};
export default async function Page() {
  return <LifetimeDeal />;
}
