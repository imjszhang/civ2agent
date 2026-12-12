<template>
  <svg
    viewBox="-60 -78 120 138"
    fill="none"
    stroke="currentColor"
    stroke-width=".85"
    aria-hidden="true"
    class="compass"
  >
    <text x="0" y="-61" text-anchor="middle" font-family="Georgia,serif" font-size="16" fill="currentColor">N</text>
    <circle r="45" />
    <circle r="37" />
    <path
      v-for="i in 48"
      :key="i"
      :transform="'rotate(' + i * 7.5 + ')'"
      :d="i % 3 ? 'M0 -44V-41' : 'M0 -44V-38'"
    />
    <g v-for="i in 8" :key="i" :transform="'rotate(' + i * 45 + ') scale(' + (i % 2 ? 0.62 : 1) + ')'">
      <path d="M0 -56L8 0H-8Z" fill="#11363b" />
      <path d="M0 -56V0H-8Z" fill="currentColor" />
    </g>
    <circle r="6" fill="#11363b" />
    <circle r="2.5" fill="currentColor" />
  </svg>
</template>
