export type TeamMemberStatus = 'active' | 'pending' | 'disabled';

interface TeamMemberStatusInput {
  disabled?: boolean;
  user: { activated?: boolean };
}

/**
 * A membership can be disabled (for example when a downgrade prunes seats)
 * while the underlying user account is activated. That membership has no
 * access, so it must not be presented as Active.
 */
export const getTeamMemberStatus = (
  member: TeamMemberStatusInput
): TeamMemberStatus => {
  if (member.disabled) return 'disabled';
  return member.user.activated === false ? 'pending' : 'active';
};
