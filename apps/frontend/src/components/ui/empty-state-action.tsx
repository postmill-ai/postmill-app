'use client';

import React, { FC, ReactNode } from 'react';
import { Button } from '@postmill-ai/react/form/button';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';

interface EmptyStateActionProps {
  children: ReactNode;
  onClick: () => void;
  permission?: [resource: string, action: string];
  secondary?: boolean;
}

export const EmptyStateAction: FC<EmptyStateActionProps> = ({
  children,
  onClick,
  permission,
  secondary,
}) => {
  const permissions = usePermissions();
  if (
    permission &&
    permissions.isResolved &&
    !permissions.hasPermission(permission[0], permission[1])
  ) {
    return null;
  }

  return <Button secondary={secondary} onClick={onClick}>{children}</Button>;
};
