import { describe, it, expect } from 'vitest';
import { getTeamMemberStatus } from './team-status';

describe('getTeamMemberStatus', () => {
  it('reports an activated, enabled membership as active', () => {
    expect(getTeamMemberStatus({ user: { activated: true } })).toBe('active');
  });

  it('reports an unactivated membership as pending', () => {
    expect(getTeamMemberStatus({ user: { activated: false } })).toBe('pending');
  });

  it('reports a disabled membership as disabled even when the user is activated', () => {
    expect(
      getTeamMemberStatus({ disabled: true, user: { activated: true } })
    ).toBe('disabled');
  });

  it('prefers disabled over pending for an unactivated disabled membership', () => {
    expect(
      getTeamMemberStatus({ disabled: true, user: { activated: false } })
    ).toBe('disabled');
  });
});
