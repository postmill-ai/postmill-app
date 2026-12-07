'use client';

import { FC } from 'react';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const BillingContact: FC = () => {
  const { billingContactEmail } = useVariables();
  const t = useT();
  const email = billingContactEmail.trim();

  if (!email) {
    return null;
  }

  return (
    <div className="text-center text-[13px] text-newTableText">
      <a
        href={`mailto:${email}`}
        className="rounded-[2px] text-btnPrimaryAccent hover:underline focus-visible:ring-2 focus-visible:ring-btnPrimary"
      >
        {t(
          'billing_contact_question',
          'Questions about your bill? Email {{email}}',
          { email }
        )}
      </a>
    </div>
  );
};
