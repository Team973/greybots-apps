<template>
  <svg class="logo" viewBox="0 0 32 32" width="30" height="30" aria-hidden="true">
    <path d="M19 2.5 L23.5 1 L24.2 2.9 L20.6 4.1 L20.6 8" fill="none" class="straw" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
    <rect x="7" y="8" width="18" height="22" rx="3" class="box" />
    <rect x="7" y="8" width="18" height="6" rx="3" class="lid" />
    <path d="M17.5 15.5 L13 22.5 H16.5 L14.5 28 L19.5 20.5 H16 Z" class="bolt" />
  </svg>
</template>

<style scoped>
.logo {
  display: block;
  flex: none;
}
.straw {
  stroke: currentColor;
}
.box {
  fill: var(--juice);
}
.lid {
  fill: var(--juice-foam);
}
.bolt {
  fill: #fff8ec;
}
</style>
