import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fake } from '@testing/fake-supabase'
import { hubApps } from '@/lib/apps'
import { recallResetReturn, rememberResetReturn, toResetReturn } from '@/lib/reset-return'
import router from '@/router/router'
import { useAuthStore } from '@/stores/auth-store'

// Signs in with the given profile and opens `path`; returns where it lands.
async function open(path: string, profile: Record<string, unknown> | null) {
  fake.user = profile ? { id: 'u1', email: 'ada@example.com' } : null
  fake.respond = () => ({ data: profile && { user_id: 'u1', ...profile } })
  await router.push(path)
  return router.currentRoute.value
}

beforeEach(async () => {
  setActivePinia(createPinia())
  // Start each test somewhere anyone can be, then forget who that was.
  await router.push('/forgot-password')
  setActivePinia(createPinia())
})

describe('who can open what', () => {
  it('sends guests to sign in, remembering the page', async () => {
    expect((await open('/', null)).fullPath).toBe('/login')
    const people = await open('/people', null)
    expect(people.name).toBe('login')
    expect(people.query.redirect).toBe('/people')
  })

  it('lets someone with a role in any app see People', async () => {
    expect((await open('/people', { role: 'pending', workshop_role: 'observer' })).name).toBe('people')
  })

  it('keeps pending accounts on the home page', async () => {
    expect((await open('/people', { role: 'pending' })).name).toBe('home')
  })

  it('keeps deactivated accounts on the home page', async () => {
    expect((await open('/people', { role: 'admin', deactivated: true })).name).toBe('home')
  })

  it('skips the sign-in page when signed in', async () => {
    expect((await open('/login', { role: 'member' })).name).toBe('home')
  })

  it('lets anyone reset a password', async () => {
    expect((await open('/reset-password', null)).name).toBe('reset-password')
    expect((await open('/forgot-password', { role: 'member' })).name).toBe('forgot-password')
  })
})

describe('returning after a password reset', () => {
  it("accepts every greybots app's address", () => {
    for (const app of hubApps) expect(toResetReturn(`${app.url}/login`)).toEqual({ url: `${app.url}/login`, appName: app.name })
  })

  it('refuses anywhere else', () => {
    const urls = [
      'https://evil.example/login',
      'https://greyscout.vercel.app.evil.example/',
      'https://greyscout.vercel.app@evil.example/',
      'http://greyscout.vercel.app/',
      'javascript:alert(1)',
      '/login',
      '',
      null,
      ['https://greyscout.vercel.app']
    ]
    for (const url of urls) expect(toResetReturn(url), String(url)).toBeNull()
  })

  it('allows local servers only in development', () => {
    expect(toResetReturn('http://localhost:5173/login')?.appName).toBe('the app at localhost:5173')
    vi.stubEnv('DEV', false)
    expect(toResetReturn('http://localhost:5173/login')).toBeNull()
    vi.unstubAllEnvs()
  })

  it('remembers one on the device, checking it again when it is read', () => {
    rememberResetReturn(toResetReturn('https://greyscout.vercel.app/login'))
    expect(recallResetReturn()?.appName).toBe('GreyScout')
    localStorage.setItem(localStorage.key(0)!, 'https://evil.example/')
    expect(recallResetReturn()).toBeNull()
    rememberResetReturn(null)
    expect(localStorage.length).toBe(0)
  })
})

describe('auth store', () => {
  it('keeps the profile it had when the server cannot be reached', async () => {
    const auth = useAuthStore()
    fake.user = { id: 'u1', email: 'ada@example.com' }
    fake.respond = () => ({ data: { user_id: 'u1', name: 'Ada', role: 'member' } })
    await auth.refresh()
    fake.respond = () => ({ error: { message: 'offline' } })
    await auth.refresh()
    expect(auth.name).toBe('Ada')
    expect(auth.hasAccess).toBe(true)
  })

  it('forgets everything on sign-out', async () => {
    const auth = useAuthStore()
    fake.user = { id: 'u1' }
    fake.respond = () => ({ data: { user_id: 'u1', role: 'member' } })
    await auth.refresh()
    await auth.signOut()
    expect(auth.isSignedIn).toBe(false)
    expect(auth.profile).toBeNull()
  })
})
