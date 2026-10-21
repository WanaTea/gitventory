<script setup lang="ts">
import { ElMessage } from 'element-plus'
import copyPathIcon from '../assets/icons/copy-path.svg'

/**
 * 「复制仓库路径」按钮。
 *
 * 它是**纯前端动作**：读的是列表里已有的 `repo.path`，写的是浏览器剪贴板，
 * 服务端不参与 —— 所以它不在 `openTargets`（服务端下发的「用外部应用打开」清单）里，
 * 而是与那组按钮并排渲染。
 *
 * 位置紧挨 Finder：两者回答的都是「这个仓库在本机哪儿」，其余按钮是「用别的应用打开」。
 * 图标取自 assets/icons/copy-path.svg（64 视框的蓝色圆角方块，与 Finder 同一套骨架）。
 */
const props = defineProps<{ path: string }>()

async function copyPath(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.path)
  } catch {
    // 剪贴板 API 在非安全上下文（非 localhost 的 http）会被拒，此时只能提示手动复制
    ElMessage.error('复制失败，请手动复制路径')
    return
  }
  ElMessage.success('已复制仓库路径')
}
</script>

<template>
  <el-tooltip
    content="复制路径"
    placement="top"
  >
    <span class="app-btn-wrap">
      <el-button
        link
        class="icon-btn"
        aria-label="复制路径"
        @click="copyPath"
      >
        <img
          :src="copyPathIcon"
          class="app-icon"
          alt=""
        >
      </el-button>
    </span>
  </el-tooltip>
</template>
