import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it } from 'vitest'
import { fake } from '@testing/fake-supabase'
import router from '@/router/router'
import { useAuthStore } from '@/stores/auth-store'

const leadPages = router.getRoutes().filter((r) => r.meta.requiresLead && !r.path.includes(':'))

// Opens a page as someone with this profile (an admin in the other apps;
// null: signed out), and returns where they land.
async function open(path: string, profile: Record<string, unknown> | null) {
  setActivePinia(createPinia())
  fake.user = null
  await router.push('/login')
  setActivePinia(createPinia())
  fake.user = profile ? { id: 'u1' } : null
  const account = { user_id: 'u1', role: 'admin', ...profile }
  // Their own profile is one row; the directory reads everyone's.
  fake.respond = (r) => ({ data: r.has('maybeSingle') ? account : r.name === 'User' ? [account] : [] })
  await router.push(path)
  return router.currentRoute.value
}

beforeEach(() => setActivePinia(createPinia()))

it('sends guests to sign in, remembering the page', async () => {
  const landed = await open('/tickets/42', null)
  expect(landed.name).toBe('login')
  expect(landed.query.redirect).toBe('/tickets/42')
})

it('goes by the Workshop role, not the one in another app', async () => {
  expect((await open('/', { workshop_role: 'pending' })).name).toBe('pending')
  expect((await open('/', { workshop_role: 'observer' })).name).toBe('home')
  expect((await open('/', { workshop_role: 'admin', deactivated: true })).name).toBe('pending')
})

it('keeps lead pages to leads', async () => {
  expect(leadPages.length).toBeGreaterThan(0)
  for (const page of leadPages) {
    expect((await open(page.path, { workshop_role: 'member' })).name, page.path).toBe('home')
    expect((await open(page.path, { workshop_role: 'lead' })).name, page.path).toBe(page.name)
  }
})

it('ranks what each role may do', async () => {
  const can = async (workshop_role: string) => {
    fake.user = { id: 'u1' }
    fake.respond = () => ({ data: { user_id: 'u1', workshop_role } })
    const auth = useAuthStore()
    await auth.refresh()
    return [auth.hasAccess, auth.isMember, auth.isLead, auth.isAdmin]
  }
  expect(await can('observer')).toEqual([true, false, false, false])
  expect(await can('member')).toEqual([true, true, false, false])
  expect(await can('lead')).toEqual([true, true, true, false])
  expect(await can('admin')).toEqual([true, true, true, true])
})
