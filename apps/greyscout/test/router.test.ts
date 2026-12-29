import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, expect, it } from 'vitest'
import { fake } from '@testing/fake-supabase'
import router from '@/router/router'

// Opens each page as someone with this role (null: signed out), and returns
// where they land.
async function land(role: string | null, paths: string[]) {
  const landed: string[] = []
  for (const path of paths) {
    fake.user = null
    await router.push('/login')
    fake.user = role ? { id: 'u1' } : null
    fake.respond = (r) => ({ data: r.name === 'User' ? { user_id: 'u1', name: 'Ada', role } : [] })
    await router.push(path)
    landed.push(router.currentRoute.value.path)
  }
  return landed
}

beforeEach(() => setActivePinia(createPinia()))

const pages = ['/data-status', '/users', '/match', '/picklist', '/match/edit/7', '/strategy', '/event-management']

it('asks guests to sign in', async () => {
  expect(new Set(await land(null, [...pages, '/account', '/event', '/upload', '/pending']))).toEqual(new Set(['/login']))
})

it('holds pending and deactivated accounts on the waiting page', async () => {
  for (const role of ['pending', 'deactivated']) expect(new Set(await land(role, [...pages, '/account', '/event']))).toEqual(new Set(['/pending']))
})

it('opens pages by role', async () => {
  const denied = '/data-status'
  expect(await land('observer', pages)).toEqual(['/data-status', '/users', denied, denied, denied, denied, denied])
  expect(await land('member', pages)).toEqual(['/data-status', '/users', '/match', '/picklist', denied, denied, denied])
  expect(await land('lead', pages)).toEqual(pages)
  expect(await land('admin', pages)).toEqual(pages)
})

it('sends a signed-in member past the login page to the schedule', async () => {
  expect(await land('member', ['/', '/register', '/pending'])).toEqual(['/schedule', '/schedule', '/schedule'])
})
