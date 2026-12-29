import { createPinia, setActivePinia } from 'pinia';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { hubForgotPasswordUrl, hubUrl } from '../src/lib/hub';
import { clockNow, formatClock, formatElapsed, setClockOffset, useNow } from '../src/lib/now';
import { useViewModeStore } from '../src/stores/view-mode-store';

describe('clock', () => {
    afterEach(() => setClockOffset(0));

    it('formats elapsed and stopwatch times', () => {
        expect([-5, 45_000, 60_000, 3_599_000, 3_900_000].map(formatElapsed)).toEqual(['0s', '45s', '1m', '59m', '1h 5m']);
        expect([-1, 65_000, 3_661_000].map(formatClock)).toEqual(['00:00', '01:05', '1:01:01']);
    });

    it('ticks, and stops with its scope', () => {
        vi.useFakeTimers({ now: 1_000_000 });
        const scope = effectScope();
        const now = scope.run(() => useNow(1000))!;
        vi.advanceTimersByTime(2000);
        expect(now.value).toBe(1_002_000);
        scope.stop();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('can be shifted', () => {
        vi.useFakeTimers({ now: 1_000_000 });
        setClockOffset(-400_000);
        expect(clockNow()).toBe(600_000);
    });
});

it('links to the hub to reset a password, with the way back', () => {
    const url = new URL(hubForgotPasswordUrl('https://greyscout.vercel.app/login?a=1&b=2'));
    expect(url.origin + url.pathname).toBe(`${hubUrl}/forgot-password`);
    expect(url.searchParams.get('return')).toBe('https://greyscout.vercel.app/login?a=1&b=2');
    expect(new URL(hubForgotPasswordUrl()).search).toBe('');
});

describe('theme', () => {
    beforeEach(() => setActivePinia(createPinia()));

    it('remembers a picked theme, and forgets it for "system"', () => {
        useViewModeStore().setThemePreference('dark');
        expect(document.documentElement.getAttribute('theme')).toBe('dark');

        setActivePinia(createPinia());
        const reloaded = useViewModeStore();
        expect(reloaded.themePreference).toBe('dark');
        reloaded.setThemePreference('system');
        expect(localStorage.length).toBe(0);
        expect(reloaded.isDarkMode).toBe(false);
    });

    it('is mobile up to 1000 px wide', () => {
        const store = useViewModeStore();
        store.updateScreenWidth(1000);
        expect(store.isMobile).toBe(true);
        store.updateScreenWidth(1001);
        expect(store.isMobile).toBe(false);
    });
});
