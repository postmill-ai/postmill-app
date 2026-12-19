'use client';

import { Button } from '@postmill-ai/react/form/button';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';

export const SaveConflictDialog = ({
  onResolve,
}: {
  onResolve: (choice: 'reload' | 'keep') => void;
}) => {
  const t = useT();

  return (
    <div className="flex flex-col gap-[24px]">
      <p className="text-[14px] leading-[22px] text-newTableText">
        {t(
          'design_save_conflict_description',
          'Someone else saved a newer version. Load it, or keep your edits and save the other version in Versions first.'
        )}
      </p>
      <div className="flex flex-col-reverse gap-[12px] min-[480px]:flex-row min-[480px]:justify-end">
        <Button secondary onClick={() => onResolve('reload')}>
          {t('design_save_conflict_reload', 'Load latest')}
        </Button>
        <Button onClick={() => onResolve('keep')}>
          {t('design_save_conflict_keep', 'Keep my version')}
        </Button>
      </div>
    </div>
  );
};
