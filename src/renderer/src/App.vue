<script setup lang="ts">
import { ref } from 'vue'
import brand from '../../../resources/brand.svg'
import AppIcon from './components/AppIcon.vue'
import PortTool from './components/PortTool.vue'
import DependencyTool from './components/DependencyTool.vue'
import StartupTool from './components/StartupTool.vue'
import HostsTool from './components/HostsTool.vue'
import CleanupTool from './components/CleanupTool.vue'

const tools = {
  ports: PortTool,
  dependencies: DependencyTool,
  startup: StartupTool,
  hosts: HostsTool,
  cleanup: CleanupTool
}
const activeTool = ref<keyof typeof tools>('ports')
</script>

<template>
  <div class="workspace">
    <header class="app-bar">
      <div class="brand" aria-label="opai 工具箱">
        <img class="brand-mark" :src="brand" alt="" />opai
      </div>
      <nav class="tool-navigation" aria-label="工具">
        <button
          class="tool-navigation-button"
          :class="{ selected: activeTool === 'ports' }"
          :aria-current="activeTool === 'ports' ? 'page' : undefined"
          @click="activeTool = 'ports'"
        >
          <AppIcon name="port" :size="16" />端口占用
        </button>
        <button
          class="tool-navigation-button"
          :class="{ selected: activeTool === 'dependencies' }"
          :aria-current="activeTool === 'dependencies' ? 'page' : undefined"
          @click="activeTool = 'dependencies'"
        >
          <AppIcon name="dependencies" :size="16" />依赖复制
        </button>
        <button
          class="tool-navigation-button"
          :class="{ selected: activeTool === 'startup' }"
          :aria-current="activeTool === 'startup' ? 'page' : undefined"
          @click="activeTool = 'startup'"
        >
          <AppIcon name="startup" :size="16" />启动项管理
        </button>
        <button
          class="tool-navigation-button"
          :class="{ selected: activeTool === 'hosts' }"
          :aria-current="activeTool === 'hosts' ? 'page' : undefined"
          @click="activeTool = 'hosts'"
        >
          <AppIcon name="hosts" :size="16" />Hosts 管理
        </button>
        <button
          class="tool-navigation-button"
          :class="{ selected: activeTool === 'cleanup' }"
          :aria-current="activeTool === 'cleanup' ? 'page' : undefined"
          @click="activeTool = 'cleanup'"
        >
          <AppIcon name="archive" :size="16" />文件归集
        </button>
      </nav>
    </header>
    <KeepAlive><component :is="tools[activeTool]" /></KeepAlive>
  </div>
</template>
