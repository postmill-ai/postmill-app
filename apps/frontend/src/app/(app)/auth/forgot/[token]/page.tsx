import { brand } from '@postmill-ai/helpers/brand';
export const dynamic = 'force-dynamic';
import { ForgotReturn } from '@postmill-ai/frontend/components/auth/forgot-return';
import { Metadata } from 'next';
export const metadata: Metadata = {
  title: `${brand.name} Forgot Password`,
  description: '',
};
export default async function Auth(params: {
  params: Promise<{
    token: string;
  }>;
}) {
  return <ForgotReturn token={(await params.params).token} />;
}
