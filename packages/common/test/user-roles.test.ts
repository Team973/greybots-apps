import { describe, expect, it } from 'vitest';
import { fake } from '@testing/fake-supabase';
import { accountStatus, allowedRoles, hasAppAccess, isAnyAppAdmin, setUserDeactivated, updateUserName, updateUserRole, type UserAccount } from '../src/lib/user-roles';

const account = (over: Partial<UserAccount> = {}): UserAccount => ({ user_id: 'u1', name: 'Ada', created_at: '2026-01-01', role: 'pending', ...over });

describe('access', () => {
    it('starts at observer', () => {
        expect(['deactivated', 'pending', 'observer', 'member', 'lead', 'admin'].map((r) => hasAppAccess(r as never))).toEqual([false, false, true, true, true, true]);
        expect(hasAppAccess(null)).toBe(false);
        expect(hasAppAccess(undefined)).toBe(false);
    });

    it('is active with a role in any one app', () => {
        expect(accountStatus(account())).toBe('pending');
        expect(accountStatus(account({ workshop_role: 'observer' }))).toBe('active');
        expect(accountStatus(account({ role: 'admin', deactivated: true }))).toBe('deactivated');
    });

    it('counts an admin of any app, unless deactivated', () => {
        expect(isAnyAppAdmin(account({ preflight_role: 'admin' }))).toBe(true);
        expect(isAnyAppAdmin(account({ role: 'lead' }))).toBe(false);
        expect(isAnyAppAdmin(account({ role: 'admin', deactivated: true }))).toBe(false);
        expect(isAnyAppAdmin(null)).toBe(false);
    });
});

describe('allowedRoles', () => {
    it('lets an admin set any role but the current one', () => {
        expect(allowedRoles('admin', 'member')).toEqual(['pending', 'observer', 'lead', 'admin']);
    });

    it('lets a lead approve and promote up to lead, never demote', () => {
        expect(allowedRoles('lead', 'pending')).toEqual(['observer', 'member', 'lead']);
        expect(allowedRoles('lead', 'member')).toEqual(['lead']);
        expect(allowedRoles('lead', 'lead')).toEqual([]);
        expect(allowedRoles('lead', 'admin')).toEqual([]);
    });

    it('lets a member promote observers but not approve new accounts', () => {
        expect(allowedRoles('member', 'observer')).toEqual(['member']);
        expect(allowedRoles('member', 'pending')).toEqual([]);
    });

    it('offers nothing to observers, strangers, or for deactivated accounts', () => {
        expect(allowedRoles('observer', 'pending')).toEqual([]);
        expect(allowedRoles(null, 'pending')).toEqual([]);
        expect(allowedRoles('admin', 'deactivated')).toEqual([]);
    });
});

describe('changing accounts', () => {
    it("changes one app's role for one person", async () => {
        await updateUserRole('u1', 'preflight_role', 'lead');
        const [request] = fake.to('User');
        expect(request.op('update')).toEqual([{ preflight_role: 'lead' }]);
        expect(request.op('eq')).toEqual(['user_id', 'u1']);
    });

    it('trims names and refuses a blank one', async () => {
        await updateUserName('u1', '  Grace ');
        expect(fake.to('User')[0].op('update')).toEqual([{ name: 'Grace' }]);
        await expect(updateUserName('u1', '  ')).rejects.toThrow('A name is required.');
        expect(fake.requests).toHaveLength(1);
    });

    it("throws the database's message when it refuses", async () => {
        fake.respond = () => ({ error: { message: 'Only admins can deactivate accounts' } });
        await expect(setUserDeactivated('u1', true)).rejects.toThrow('Only admins can deactivate accounts');
    });
});
