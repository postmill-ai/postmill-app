import { brand } from '@postmill-ai/helpers/brand';
import { Metadata } from 'next';
import { DashboardComponent } from '@postmill-ai/frontend/components/dashboard/dashboard.component';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Dashboard',
  description: `${brand.name} Dashboard`,
};

export default function DashboardPage() {
  return <DashboardComponent />;
}
