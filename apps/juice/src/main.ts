import './styles/main.css'

import { createApp } from 'vue'
import { createRouter, createWebHistory } from 'vue-router'

import App from './App.vue'
import { initTheme } from './lib/theme'

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: () => import('./views/DashboardView.vue') },
    { path: '/channel/:node(\\d+)', component: () => import('./views/ChannelView.vue'), props: (r) => ({ node: Number(r.params.node) }) },
    { path: '/history', component: () => import('./views/HistoryView.vue') },
    { path: '/log', component: () => import('./views/LogView.vue') },
    { path: '/commission', component: () => import('./views/CommissionView.vue') },
    { path: '/system', component: () => import('./views/SystemView.vue') },
    { path: '/settings', component: () => import('./views/SettingsView.vue') },
    { path: '/:pathMatch(.*)*', redirect: '/' }
  ]
})

router.afterEach((to) => {
  const names: Record<string, string> = {
    '/history': 'History',
    '/log': 'Log',
    '/commission': 'Commission',
    '/system': 'System',
    '/settings': 'Settings'
  }
  const name = to.path.startsWith('/channel/') ? `Node ${to.params.node}` : names[to.path]
  document.title = name ? `${name} · Juice` : 'Juice'
})

initTheme()
createApp(App).use(router).mount('#app')
