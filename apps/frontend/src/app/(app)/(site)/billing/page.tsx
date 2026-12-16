import { brand } from '@postmill-ai/helpers/brand';
export const dynamic = 'force-dynamic';
import { BillingComponent } from '@postmill-ai/frontend/components/billing/billing.component';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `${brand.name} Billing`,
  description: '',
};
export default async function Page() {
  return (
    <div className="bg-newBgColorInner flex-1 flex-col flex p-[20px] gap-[12px]">
      <BillingComponent />
    </div>
  );
}
