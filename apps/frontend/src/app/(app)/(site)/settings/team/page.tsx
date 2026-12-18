'use client';

import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { useVariables } from '@postmill-ai/react/helpers/variable.context';
import { TeamsComponent } from '@postmill-ai/frontend/components/settings/teams.component';
import { SettingsGate } from '@postmill-ai/frontend/components/settings/settings-gate';

export default function Page() {
  const user = useUser();
  const permissions = usePermissions();
  const { isGeneral } = useVariables();
  // Reading the roster exposes teammate email/account metadata, so the page
  // needs the same members:read grant as GET /settings/team (manage implies it).
  const allow =
    user && permissions.isResolved
      ? (user.tier?.team_members ?? 0) > 1 &&
        isGeneral &&
        permissions.hasPermission('members', 'read')
      : undefined;
  return (
    <SettingsGate allow={allow}>
      <TeamsComponent />
    </SettingsGate>
  );
}
