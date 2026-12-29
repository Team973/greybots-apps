import { beforeEach, expect, it } from 'vitest'
import { hasRole, type Role } from '@/lib/roles'
import router from '@/router/router'
import { useDeviceStore } from '@/stores/device-store'
import { useSessionStore } from '@/stores/session-store'
import { freshDevice } from './support'

beforeEach(freshDevice)

const paths = ['/', '/display', '/pit-setup', '/script', '/report']

// Opens each page as someone with this role (null: signed out), and returns
// where they land.
async function land(role: Role | null, pages = paths, mode: 'kiosk' | 'web' | null = 'web') {
  const landed: string[] = []
  for (const page of pages) {
    useDeviceStore().config = mode && ({ mode } as never)
    useSessionStore().user = null
    await router.push('/login?away')
    useSessionStore().user = role && { id: 'u', name: 'Ada', role, source: 'web' }
    await router.push(page)
    landed.push(router.currentRoute.value.path)
  }
  return landed
}

it('sets the device up first', async () => {
  expect(await land(null, ['/', '/report'], null)).toEqual(['/setup', '/setup'])
})

it('asks for a sign-in, except for a kiosk showing the pit display', async () => {
  expect(new Set(await land(null))).toEqual(new Set(['/login']))
  expect(await land(null, ['/display', '/'], 'kiosk')).toEqual(['/display', '/login'])
  expect(await land(null, ['/register'], 'kiosk')).toEqual(['/login'])
})

it('opens pages by role', async () => {
  for (const role of ['pending', 'deactivated'] as const) expect(new Set(await land(role))).toEqual(new Set(['/pending']))
  expect(new Set(await land('observer'))).toEqual(new Set(['/display']))
  expect(await land('member')).toEqual(['/', '/display', '/', '/', '/'])
  expect(await land('lead')).toEqual(['/', '/display', '/pit-setup', '/script', '/'])
  expect(await land('admin')).toEqual(paths)
})

it('ranks roles', () => {
  expect(hasRole('lead', 'member')).toBe(true)
  expect(hasRole('member', 'lead')).toBe(false)
  expect(hasRole(null, 'deactivated')).toBe(false)
})
