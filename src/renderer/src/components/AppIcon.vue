<script setup lang="ts">
defineProps<{ name: string; size?: number }>()
const paths: Record<string, string> = {
  folder: 'M3 7V5a2 2 0 0 1 2-2h4l2 3h8a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  copy: 'M8 8h11v13H8V8ZM16 8V3H3v13h5',
  plus: 'M12 5v14M5 12h14',
  trash: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  plug: 'M8 3v5m8-5v5M6 8h12v3a6 6 0 0 1-6 6v4m-6-13v3a6 6 0 0 0 6 6',
  search: 'm21 21-4.5-4.5M19 10.5a8.5 8.5 0 1 1-17 0 8.5 8.5 0 0 1 17 0Z',
  refresh: 'M20 7v5h-5M4 17v-5h5m10.3-3A8 8 0 0 0 5.2 5.8L4 7m16 10-1.2 1.2A8 8 0 0 1 4.7 15',
  left: 'm14 6-6 6 6 6',
  right: 'm10 6 6 6-6 6',
  down: 'm6 9 6 6 6-6',
  up: 'm6 15 6-6 6 6',
  close: 'm6 6 12 12M6 18 18 6',
  power: 'M12 2v10m-6-7a9 9 0 1 0 12 0',
  sort: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
  alert:
    'M12 8v5m0 3h.01M10.3 3.9l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.7-3.1l-8-14a2 2 0 0 0-3.4 0Z',
  check: 'm5 12 4 4L19 6',
  empty: 'M8 3v4m8-4v4M6 7h12v4a6 6 0 0 1-6 6v4m-6-14v4a6 6 0 0 0 6 6',
  hosts: 'M6 3h8l5 5v13H6V3Zm8 0v5h5M9.5 13h6m-6 4h6',
  edit: 'M4 20h4L19 9l-4-4L4 16v4Zm10-14 4 4',
  text: 'M4 6h16M4 12h16M4 18h10',
  shield: 'M12 3l7 3v6c0 4.5-3 8.2-7 9-4-.8-7-4.5-7-9V6l7-3Z',
  archive: 'M3 6h18v4H3V6Zm1 4h16v10H4V10Zm5 4h6',
  restore: 'M4 12a8 8 0 1 0 3-6.2M4 4v5h5',
  undo: 'M4 9h10a5 5 0 0 1 0 10H9M4 9l4-4M4 9l4 4'
}
</script>

<template>
  <svg
    :width="size ?? 18"
    :height="size ?? 18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.65"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path :d="paths[name] ?? paths.plug" />
  </svg>
</template>
