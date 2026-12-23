<script setup lang="ts">
/**
 * 历史统计页 —— 独立成页（用户 m08707：「历史统计可以单独开个小页面给他，
 * 一次性看所有模式的数据」）
 *
 * ── 为什么从图片页搬出来 ──
 * 原先统计卡 + 趋势图 + 记录列表 + 导出全塞在图片页右栏里，那是「一块板」装不下的东西：
 * 实测右栏 `pane pane--result` > `hist` 卡 > 统计行 **三层盒子套盒子**，
 * 而且不管你看不看它都占着识别结果的空间。用户要的是「一次性看所有模式的数据」——
 * 那本来就是一次专门的查看行为，不是识别流程的副产品。
 *
 * 页面本身只负责**标题 + 容器**，具体内容复用 `HistoryPanel`（那段有 56 项 e2e 覆盖，
 * 不重写）。统计口径、趋势图重绘、CSV 隐私白名单都在那里。
 */
import AppTopBar from '../components/AppTopBar.vue'
import HistoryPanel from '../components/HistoryPanel.vue'
</script>

<template>
  <main class="page">
    <AppTopBar />

    <header class="page__head">
      <h1>历史统计</h1>
      <p>所有识别模式的数据汇总，可按模式和时间范围筛选。记录只存在这台设备上。</p>
    </header>

    <HistoryPanel />
  </main>
</template>
