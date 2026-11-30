<script setup lang="ts">
import type { Flag } from '@/lib/api'

// invertedHealthy: flags where "set" is the healthy state (MEMSTAT).
defineProps<{ flags: Flag[]; invertedHealthy?: string[] }>()
</script>

<template>
  <div class="table-wrap">
    <table class="data">
      <thead>
        <tr>
          <th>Bit</th>
          <th>Name</th>
          <th>State</th>
          <th>Meaning</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="f in flags" :key="f.bit">
          <td class="num">{{ f.bit }}</td>
          <td class="mono">{{ f.name }}</td>
          <td>
            <template v-if="invertedHealthy?.includes(f.name)">
              <span class="pill" :class="f.set ? 'ok' : 'crit'">{{ f.set ? 'Healthy (1)' : 'Fault (0)' }}</span>
            </template>
            <template v-else-if="f.fault">
              <span class="pill" :class="f.set ? 'crit' : ''">{{ f.set ? 'Set' : 'Clear' }}</span>
            </template>
            <template v-else>
              <span class="pill">{{ f.set ? 'Set' : 'Clear' }}</span>
            </template>
          </td>
          <td class="small">{{ f.description }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
