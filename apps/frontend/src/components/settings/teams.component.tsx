'use client';

import { Button } from '@postmill-ai/react/form/button';
import { useFetch } from '@postmill-ai/helpers/utils/custom.fetch';
import useSWR from 'swr';
import React, { useCallback, useMemo, useState } from 'react';
import { useUser } from '@postmill-ai/frontend/components/layout/user.context';
import { useModals } from '@postmill-ai/frontend/components/layout/new-modal';
import { Input } from '@postmill-ai/react/form/input';
import { useForm, FormProvider } from 'react-hook-form';
import { Select } from '@postmill-ai/react/form/select';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { AddTeamMemberDto } from '@postmill-ai/nestjs-libraries/dtos/settings/add.team.member.dto';
import { CreateTeamUserDto } from '@postmill-ai/nestjs-libraries/dtos/settings/create-team-user.dto';
import { useToaster } from '@postmill-ai/react/toaster/toaster';
import { deleteDialog } from '@postmill-ai/react/helpers/delete.dialog';
import copy from 'copy-to-clipboard';
import { useT } from '@postmill-ai/react/translation/get.transation.service.client';
import { DataTable, StatusPill, AvatarCell } from '@postmill-ai/frontend/components/ui/data-table';
import { useRoles, RoleItem } from '@postmill-ai/frontend/components/settings/roles/hooks/use-roles';
import { usePermissions } from '@postmill-ai/frontend/components/layout/use-permissions';
import { ManageRolesModal } from '@postmill-ai/frontend/components/settings/roles/manage-roles.modal';
import { readErrorMessage } from '@postmill-ai/frontend/components/media-tools/designer/read-error-message';
import {
  getTeamMemberStatus,
  type TeamMemberStatus,
} from '@postmill-ai/frontend/components/settings/team-status';
import { shouldRetryReadError } from '@postmill-ai/frontend/components/shared/swr-read-retry';

const PAGE_SIZE = 25;

const STATUS_DISPLAY: Record<
  TeamMemberStatus,
  { pill: 'green' | 'amber' | 'red'; labelKey: string; label: string }
> = {
  active: { pill: 'green', labelKey: 'active', label: 'Active' },
  pending: { pill: 'amber', labelKey: 'pending', label: 'Pending' },
  disabled: { pill: 'red', labelKey: 'disabled', label: 'Disabled' },
};

/**
 * `customFetch` resolves with the raw `Response` for 4xx/5xx too, so callers
 * must inspect `ok` themselves. Nest returns either a string or an array of
 * validation messages; surface whichever is present, else the translated
 * fallback.
 */
const getResponseErrorMessage = async (res: Response, fallback: string) => {
  const body = await res.json().catch(() => ({} as { message?: unknown }));
  const message = body?.message;
  if (Array.isArray(message)) {
    return message.filter(Boolean).join(', ') || fallback;
  }
  return typeof message === 'string' && message ? message : fallback;
};

const CreateUserForm = ({ onDone }: { onDone: () => void }) => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const { data: rolesList } = useRoles();
  const resolver = useMemo(() => classValidatorResolver(CreateTeamUserDto), []);
  const form = useForm({ values: { email: '', password: '', roleId: '' }, resolver, mode: 'onChange' });

  const submit = useCallback(async (values: { email: string; password: string; roleId: string }) => {
    const res = await fetch('/settings/team/create-user', {
      method: 'POST',
      body: JSON.stringify({
        email: values.email,
        password: values.password,
        ...(values.roleId ? { roleId: values.roleId } : {}),
      }),
    });
    // Guard the success path — the shared fetch does not throw on 4xx, so an unconditional
    // success toast + onDone() previously fired even on a 400 (spurious "created", swallowed error).
    // A 429 already gets the shared localized rate-limit notice.
    if (!res.ok) {
      if (res.status !== 429) {
        toast.show(
          await readErrorMessage(res, t('create_user_failed', 'Failed to create user')),
          'warning'
        );
      }
      return;
    }
    toast.show(t('user_created', 'User created successfully'), 'success');
    onDone();
  }, [fetch, toast, t, onDone]);

  return (
    <FormProvider {...form}>
      <form method="post" onSubmit={form.handleSubmit(submit)} className="flex flex-col gap-[10px] p-[16px] pt-0">
        <Input label={t('email', 'Email')} name="email" placeholder={t('enter_email', 'Enter email')} />
        <Input label={t('password', 'Password')} name="password" type="password" placeholder={t('enter_password', 'Enter password')} />
        <Select label={t('role', 'Role')} name="roleId">
          <option value="">{t('select_role', 'Select Role')}</option>
          {(rolesList || []).map((r: RoleItem) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </Select>
        <Button type="submit" className="mt-[18px]">{t('create_user', 'Create User')}</Button>
      </form>
    </FormProvider>
  );
};


const nameFromEmail = (email: string) =>
  email
    .split('@')[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

export const InviteMemberForm = ({ onDone }: { onDone: () => void }) => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const { data: rolesList } = useRoles();
  const resolver = useMemo(() => classValidatorResolver(AddTeamMemberDto), []);
  const form = useForm({ values: { email: '', roleId: '', sendEmail: true }, resolver, mode: 'onChange' });

  const submit = useCallback(async (values: { email: string; roleId: string; sendEmail: boolean }) => {
    const res = await fetch('/settings/team', {
      method: 'POST',
      body: JSON.stringify({
        email: values.email,
        sendEmail: values.sendEmail,
        ...(values.roleId ? { roleId: values.roleId } : {}),
      }),
    });
    // The shared fetch resolves handled refusals (billing 402, ordinary 403,
    // 429) with a non-OK Response, so parsing the body unconditionally would
    // read the error envelope as `{ url }` and claim the invite was sent.
    // A 429 already gets the shared localized rate-limit notice.
    if (!res.ok) {
      if (res.status !== 429) {
        toast.show(
          await readErrorMessage(res, t('failed_to_invite_member', 'Failed to send invitation')),
          'warning'
        );
      }
      return;
    }
    const { url } = await res.json();
    if (values.sendEmail) {
      toast.show(t('invitation_link_sent', 'Invitation link sent'), 'success');
    } else if (typeof url === 'string' && url) {
      copy(url);
      toast.show(t('link_copied_to_clipboard', 'Link copied to clipboard'), 'success');
    } else {
      // Never report "copied" for a link the server did not return.
      toast.show(
        t('invite_link_unavailable', 'Invitation created, but the link could not be copied'),
        'warning'
      );
    }
    onDone();
  }, [fetch, toast, t, onDone]);

  return (
    <FormProvider {...form}>
      <form onSubmit={form.handleSubmit(submit)} className="flex flex-col gap-[10px] p-[16px] pt-0">
        <Input label={t('email', 'Email')} name="email" placeholder={t('enter_email', 'Enter email')} />
        <Select label={t('role', 'Role')} name="roleId">
          <option value="">{t('select_role', 'Select Role')}</option>
          {(rolesList || []).map((r: RoleItem) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </Select>
        <div className="flex gap-[5px] items-center">
          <input type="checkbox" aria-label={t('send_invitation_via_email', 'Send invitation via email?')} {...form.register('sendEmail')} className="w-[16px] h-[16px] rounded-[4px] accent-btnPrimary cursor-pointer" />
          <span className="text-[13px]">{t('send_invitation_via_email', 'Send invitation via email?')}</span>
        </div>
        <Button type="submit" className="mt-[18px]">{t('send_invitation_link', 'Send Invitation Link')}</Button>
      </form>
    </FormProvider>
  );
};

export const TeamsComponent = () => {
  const fetch = useFetch();
  const user = useUser();
  const modals = useModals();
  const toast = useToaster();
  const t = useT();

  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState<string>('all');
  const [sortBy, setSortBy] = useState<'name' | 'joined'>('joined');
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const { hasPermission, isOwner } = usePermissions();
  const { data: rolesList } = useRoles();
  const canManageMembers = hasPermission('members', 'manage');

  const roleById = useMemo(() => {
    const map = new Map<string, RoleItem>();
    (rolesList || []).forEach((r) => map.set(r.id, r));
    return map;
  }, [rolesList]);

  // Members can be managed when the actor has members:manage, isn't acting on
  // themselves, and only the owner may touch another owner.
  const canManageMember = useCallback(
    (m: { roleId: string | null; user: { id: string } }) =>
      canManageMembers &&
      m.user.id !== user?.id &&
      (isOwner || !(
        roleById.get(m.roleId || '')?.isSystem &&
        roleById.get(m.roleId || '')?.key === 'owner'
      )),
    [canManageMembers, isOwner, roleById, user?.id]
  );

  const loadTeam = useCallback(async () => {
    const res = await fetch('/settings/team');
    // The shared fetch returns the response instead of throwing on 4xx/5xx.
    // Reading `.users` off a refusal envelope (402 team-seat cap, 403 RBAC)
    // yielded `undefined`, which rendered "No team members yet". Throw so SWR
    // lands in its error state and the list shows the failure with a retry.
    if (!res.ok) {
      // Tag the status so the hook's shouldRetryOnError can skip the retry: a
      // 402 was already handled by the payment dialog, and re-requesting a final
      // refusal would re-open that dismissed dialog on every backoff.
      throw Object.assign(
        new Error(t('failed_loading_team', 'Failed to load team')),
        { status: res.status }
      );
    }
    return ((await res.json()).users || []) as Array<{
      roleId: string | null;
      disabled?: boolean;
      user: {
        email: string;
        id: string;
        activated?: boolean;
        profile?: { name?: string | null; pictureId?: string | null } | null;
      };
    }>;
  }, [fetch, t]);

  const { data, mutate, isLoading, error } = useSWR('/api/teams', loadTeam, {
    revalidateOnFocus: false, revalidateOnReconnect: false, revalidateIfStale: false,
    // The app-wide budget retries three times; skip it for final 4xx refusals
    // (the handled 402 paywall must not re-open) while keeping 5xx retries.
    shouldRetryOnError: shouldRetryReadError,
  });

  const { members, totalMembers, currentPage } = useMemo(() => {
    if (!data) return { members: [], totalMembers: 0, currentPage: 0 };
    let list = data.map((m, idx) => ({ ...m, _sortIdx: idx }));

    if (search) {
      const q = search.toLowerCase();
      list = list.filter((m) => m.user.email.toLowerCase().includes(q) || (m.user.profile?.name || '').toLowerCase().includes(q));
    }

    if (roleFilter !== 'all') {
      list = list.filter((m) => m.roleId === roleFilter);
    }

    if (sortBy === 'name') {
      list.sort((a, b) => (a.user.profile?.name || a.user.email).localeCompare(b.user.profile?.name || b.user.email));
    }

    const totalMembers = list.length;
    const currentPage = Math.min(page, Math.max(0, Math.ceil(totalMembers / PAGE_SIZE) - 1));
    const start = currentPage * PAGE_SIZE;
    return {
      members: list.slice(start, start + PAGE_SIZE),
      totalMembers,
      currentPage,
    };
  }, [data, search, roleFilter, sortBy, page]);

  // Selection only ever applies to rows the actor may actually remove. Deriving
  // it from the predicate keeps a stale id (role changed, permissions reloaded)
  // from showing a count or a Remove Selected action for an unmanageable row.
  const manageableMemberIds = useMemo(
    () => new Set((data || []).filter(canManageMember).map((m) => m.user.id)),
    [data, canManageMember]
  );

  const selectedManageableIds = useMemo(
    () => Array.from(selected).filter((id) => manageableMemberIds.has(id)),
    [selected, manageableMemberIds]
  );

  const openInvite = useCallback(() => {
    modals.openModal({
      title: t('invite_member', 'Invite Member'),
      withCloseButton: true,
      children: <InviteMemberForm onDone={() => { modals.closeAll(); mutate(); }} />,
    });
  }, [modals, t, mutate]);

  const openCreateUser = useCallback(() => {
    modals.openModal({
      title: t('create_user', 'Create User'),
      withCloseButton: true,
      children: <CreateUserForm onDone={() => { modals.closeAll(); mutate(); }} />,
    });
  }, [modals, t, mutate]);

  const openManageRoles = useCallback(() => {
    modals.openModal({
      title: t('manage_roles', 'Manage roles'),
      withCloseButton: true,
      size: '760px',
      children: <ManageRolesModal />,
    });
  }, [modals, t]);

  const remove = useCallback((toRemove: { user: { id: string } }) => async () => {
    if (!(await deleteDialog(t('are_you_sure_remove_team_member', 'Are you sure you want to remove this team member?')))) return;
    const fallback = t('remove_team_member_failed', 'Failed to remove team member');
    try {
      const res = await fetch(`/settings/team/${toRemove.user.id}`, { method: 'DELETE' });
      if (!res.ok) {
        // The shared response handler already shows the localized rate-limit
        // notice; a second toast would replace it with the raw throttler text.
        if (res.status !== 429) {
          toast.show(await getResponseErrorMessage(res, fallback), 'warning');
        }
      }
    } catch {
      toast.show(fallback, 'warning');
    }
    await mutate();
  }, [fetch, mutate, t, toast]);

  const reEnable = useCallback((toEnable: { user: { id: string } }) => async () => {
    const fallback = t('re_enable_team_member_failed', 'Failed to re-enable team member');
    try {
      const res = await fetch(`/settings/team/${toEnable.user.id}/re-enable`, { method: 'POST' });
      if (res.ok) {
        toast.show(t('team_member_reenabled', 'Team member re-enabled'), 'success');
      } else if (res.status !== 429) {
        toast.show(await getResponseErrorMessage(res, fallback), 'warning');
      }
    } catch {
      toast.show(fallback, 'warning');
    }
    await mutate();
  }, [fetch, mutate, t, toast]);

  const changeRole = useCallback((member: { user: { id: string } }) => async (e: React.ChangeEvent<HTMLSelectElement>) => {
    const roleId = e.target.value;
    if (!roleId) return;
    const fallback = t('change_team_member_role_failed', 'Failed to change team member role');
    try {
      const res = await fetch(`/settings/roles/team/${member.user.id}/role`, {
        method: 'PUT',
        body: JSON.stringify({ roleId }),
      });
      if (!res.ok) {
        // 429 already has the shared localized notice; don't overwrite it.
        if (res.status !== 429) {
          toast.show(await getResponseErrorMessage(res, fallback), 'warning');
        }
      }
    } catch {
      toast.show(fallback, 'warning');
    }
    await mutate();
  }, [fetch, mutate, t, toast]);

  const bulkRemove = useCallback(async () => {
    if (!(await deleteDialog(t('remove_selected_confirm', 'Are you sure you want to remove the selected members?')))) return;
    // Defense in depth: never send a DELETE for a row the actor cannot manage,
    // even if selection state was populated before a role or permission change.
    const ids = selectedManageableIds;
    if (!ids.length) {
      setSelected(new Set());
      return;
    }

    const fallback = t('remove_selected_failed', 'Failed to remove the selected members');
    const failed = new Set<string>();
    const gone = new Set<string>();
    let firstError: string | null = null;
    let toastableFailure = false;

    // Sequential, not parallel: the server's last-owner guard counts owners and
    // then deletes without a lock, so concurrent removals could delete every
    // owner of the organization at once.
    for (const id of ids) {
      try {
        const res = await fetch(`/settings/team/${id}`, { method: 'DELETE' });
        if (!res.ok) {
          failed.add(id);
          // 404 means the member is already gone; a retained id has no row left
          // to uncheck. 429 is already covered by the shared localized notice.
          if (res.status === 404) {
            gone.add(id);
          }
          if (res.status !== 429) {
            toastableFailure = true;
            firstError ||= await getResponseErrorMessage(res, fallback);
          }
        }
      } catch {
        failed.add(id);
        toastableFailure = true;
      }
    }

    // Refresh and keep only retryable failures selected so the user can see
    // exactly which members are still present and retry them.
    let fresh: Array<{ user: { id: string } }> | undefined;
    try {
      fresh = await mutate();
    } catch {
      // The refusal is already captured; keep the failures selected on a failed refresh.
    }
    const presentIds = Array.isArray(fresh)
      ? new Set(fresh.map((member) => member.user.id))
      : null;
    setSelected(
      new Set(
        [...failed].filter(
          (id) => !gone.has(id) && (!presentIds || presentIds.has(id))
        )
      )
    );

    if (failed.size && toastableFailure) {
      const message = failed.size === ids.length
        ? firstError || fallback
        : t(
            'remove_selected_partial_failed',
            '{{failed}} of {{total}} selected members could not be removed',
            { failed: failed.size, total: ids.length }
          );
      toast.show(message, 'warning');
    }
  }, [fetch, selectedManageableIds, mutate, t, toast]);

  const memberRoleDisplay = useCallback((roleId: string | null) => {
    if (!roleId) return '—';
    return roleById.get(roleId)?.name || '—';
  }, [roleById]);

  return (
    <div className="flex flex-col">
      <div className="flex items-center justify-end gap-[8px] mb-[16px]">
        {canManageMembers && <Button onClick={openInvite}>{t('invite_member', 'Invite Member')}</Button>}
        {canManageMembers && <Button secondary onClick={openCreateUser}>{t('create_user', 'Create User')}</Button>}
        {canManageMembers && <Button secondary onClick={openManageRoles}>{t('manage_roles', 'Manage roles')}</Button>}
      </div>

      <div className="flex items-center mobile:flex-col mobile:items-stretch gap-[12px] mb-[16px]">
        <div className="flex-1">
          <input
            type="text"
            value={search}
            onChange={(e) => { setSearch(e.target.value); setPage(0); }}
            placeholder={t('search_by_name_or_email', 'Search by name or email...')}
            className="w-full px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
          />
        </div>
        <select
          aria-label={t('filter_by_role', 'Filter by role')}
          value={roleFilter}
          onChange={(e) => { setRoleFilter(e.target.value); setPage(0); }}
          className="mobile:w-full px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
        >
          <option value="all">{t('all_roles', 'All Roles')}</option>
          {(rolesList || []).map((r) => (
            <option key={r.id} value={r.id}>{r.name}</option>
          ))}
        </select>
        <select
          aria-label={t('sort_by', 'Sort by')}
          value={sortBy}
          onChange={(e) => setSortBy(e.target.value as 'name' | 'joined')}
          className="mobile:w-full px-[12px] py-[8px] bg-newBgColor border border-newTableBorder rounded-[8px] text-[14px] outline-hidden"
        >
          <option value="joined">{t('joined_date', 'Joined Date')}</option>
          <option value="name">{t('name', 'Name')}</option>
        </select>
      </div>

      <div className="bg-newBgColorInner border-newTableBorder border rounded-[12px] p-[24px] overflow-x-auto">
        {isLoading && (
          <div className="flex flex-col gap-[8px] py-[16px]">
            {Array.from({ length: 5 }).map((_, i) => (
              <div key={i} className="flex items-center gap-[12px] animate-pulse" style={{ animationDelay: `${i * 100}ms` }}>
                <div className="h-[16px] bg-newTableHeader rounded-[4px]" style={{ flex: i === 0 ? 2 : 1.5 }} />
                <div className="h-[16px] bg-newTableHeader rounded-[4px]" style={{ flex: 1 }} />
                <div className="h-[16px] bg-newTableHeader rounded-[4px]" style={{ flex: 1 }} />
                <div className="h-[16px] bg-newTableHeader rounded-[4px]" style={{ flex: 1 }} />
                <div className="h-[16px] bg-newTableHeader rounded-[4px]" style={{ flex: i < 3 ? 1 : 0.5 }} />
              </div>
            ))}
          </div>
        )}

        {!isLoading && error && !data && (
          <div className="flex flex-col items-center py-[40px] gap-[8px]">
            <div className="text-dangerText text-[14px]">{t('failed_loading_team', 'Failed to load team')}</div>
            <button onClick={() => window.location.reload()} className="text-[12px] text-textColor hover:underline">{t('try_again', 'Try again')}</button>
          </div>
        )}

        {!isLoading && !error && (!data || data.length === 0) && (
          <div className="flex flex-col items-center py-[40px] gap-[16px]">
            <div className="text-newTableText text-[14px]">{t('no_team_members', 'No team members yet')}</div>
            {canManageMembers && <Button onClick={openInvite}>{t('invite_first_member', 'Invite your first member')}</Button>}
          </div>
        )}

        {!isLoading && data && data.length > 0 && (
          <>
            <DataTable
              columns={[
                {
                  key: 'name',
                  header: t('name', 'Name'),
                  render: (m: any) => (
                    <AvatarCell
                      email={m.user.email}
                      // Show the stored name as written (lodash capitalize turned
                      // "Maya Lindqvist" into "Maya lindqvist"); without one, read
                      // "jordan.ellis@…" as "Jordan Ellis".
                      name={m.user.profile?.name || nameFromEmail(m.user.email)}
                      subtitle={m.user.email}
                    />
                  ),
                },
                {
                  key: 'role',
                  header: t('role', 'Role'),
                  render: (m: any) =>
                    canManageMember(m) ? (
                      <select
                        aria-label={t('role_for_user', 'Role — {{user}}', {
                          user: m.user.profile?.name || m.user.email,
                        })}
                        value={m.roleId || ''}
                        onChange={changeRole(m)}
                        className="bg-newBgColor border border-newTableBorder rounded-[8px] px-[8px] py-[4px] text-[13px] outline-hidden"
                      >
                        {!m.roleId && <option value="">{t('select_role', 'Select Role')}</option>}
                        {(rolesList || []).map((r) => (
                          <option key={r.id} value={r.id}>{r.name}</option>
                        ))}
                      </select>
                    ) : (
                      <span className="text-newTableText">{memberRoleDisplay(m.roleId)}</span>
                    ),
                },
                {
                  key: 'status',
                  // The shared `status` label ends in a colon for inline use.
                  header: t('status', 'Status:').replace(/\s*[:：]\s*$/, ''),
                  render: (m: any) => {
                    const status = STATUS_DISPLAY[getTeamMemberStatus(m)];
                    return (
                      <StatusPill
                        status={status.pill}
                        label={t(status.labelKey, status.label)}
                      />
                    );
                  },
                },
                {
                  key: 'actions',
                  header: t('actions', 'Actions'),
                  align: 'right',
                  render: (m: any) =>
                    canManageMember(m) ? (
                      <div className="flex items-center justify-end gap-[12px]">
                        {m.disabled && (
                          <button onClick={reEnable(m)} className="text-[12px] text-btnPrimary hover:underline transition-colors">
                            {t('re_enable_member', 'Re-enable')}
                          </button>
                        )}
                        <button onClick={remove(m)} className="text-[12px] text-dangerText hover:text-red-300 transition-colors">
                          {t('remove', 'Remove')}
                        </button>
                      </div>
                    ) : (
                      <span className="text-[12px] text-newTableText">—</span>
                    ),
                },
              ]}
              data={members}
              keyExtractor={(m: any) => m.user.id}
              selectedIds={canManageMembers ? selectedManageableIds : undefined}
              onSelectionChange={canManageMembers ? (ids) => setSelected(new Set(ids)) : undefined}
              isSelectable={canManageMember}
              page={currentPage + 1}
              total={totalMembers}
              limit={PAGE_SIZE}
              onPageChange={(p) => setPage(p - 1)}
            />

            {canManageMembers && selectedManageableIds.length > 0 && (
              <div className="flex items-center gap-[8px] mt-[12px] pt-[12px] border-t border-newTableBorder">
                <span className="text-[13px] text-newTableText">
                  {t('n_selected_count', '{{count}} selected', { count: selectedManageableIds.length })}
                </span>
                <Button secondary className="h-[32px]! text-[12px]!" onClick={bulkRemove}>
                  {t('remove_selected', 'Remove Selected')}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
};
