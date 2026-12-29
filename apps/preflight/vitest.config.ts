import { mergeConfig } from 'vitest/config'

import base from '../../packages/common/testing/vitest-base'
import app from './vite.config'

export default mergeConfig(mergeConfig(app, base), {
  // The app's local database, in memory.
  test: { setupFiles: ['fake-indexeddb/auto'] }
})
