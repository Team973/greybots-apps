// Who's at the charging station, for the command log. Juice has no
// accounts: it runs on the shop network, and the name is just remembered in
// this browser.

import { ref, watch } from 'vue'

function read() {
  try {
    return localStorage.getItem('juice.operator') ?? ''
  } catch {
    return ''
  }
}

export const operator = ref(read())

watch(operator, (v) => {
  try {
    localStorage.setItem('juice.operator', v.trim())
  } catch {
    // not remembered
  }
})

export const operatorOrNull = () => operator.value.trim() || null
