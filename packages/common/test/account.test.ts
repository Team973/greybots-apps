import { describe, expect, it } from 'vitest';
import { fake } from '@testing/fake-supabase';
import { ensureUserProfile, readFormValues } from '../src/lib/account';

const user = { id: 'u1', user_metadata: { name: ' Ada ' } } as never;

describe('ensureUserProfile', () => {
    it('returns the existing profile without writing', async () => {
        fake.respond = () => ({ data: { user_id: 'u1', role: 'lead' } });
        expect(await ensureUserProfile(user)).toMatchObject({ role: 'lead' });
        expect(fake.requests).toHaveLength(1);
        expect(fake.requests[0].op('eq')).toEqual(['user_id', 'u1']);
    });

    it('creates a missing one, leaving the roles to the database', async () => {
        fake.respond = (r) => ({ data: r.has('insert') ? { user_id: 'u1', role: 'pending' } : null });
        expect(await ensureUserProfile(user)).toMatchObject({ role: 'pending' });
        expect(fake.requests[1].op('insert')).toEqual([{ user_id: 'u1', name: 'Ada' }]);
    });

    it("throws when it can't be read, rather than creating another", async () => {
        fake.respond = () => ({ error: { message: 'offline' } });
        await expect(ensureUserProfile(user)).rejects.toThrow('offline');
        expect(fake.requests).toHaveLength(1);
    });
});

it('reads named inputs from a form, however they were filled', () => {
    const form = document.createElement('form');
    form.innerHTML = '<input name="email" /><input name="password" type="password" /><input /><button name="go"></button>';
    (form.elements[0] as HTMLInputElement).value = 'a@b.c';
    expect(readFormValues(form)).toEqual({ email: 'a@b.c', password: '' });
});
