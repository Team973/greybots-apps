import { mergeConfig } from 'vitest/config'

import base from '../../packages/common/testing/vitest-base'
import app from './vite.config'

export default mergeConfig(app, base)
