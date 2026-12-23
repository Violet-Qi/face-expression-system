import { createRouter, createWebHashHistory, type RouteRecordRaw } from 'vue-router'

/**
 * 用 hash 模式而不是 history 模式 —— 因为最终要打包进 Capacitor / Electron，
 * file:// 协议下 history 模式的深链会 404。hash 模式三端都一样能跑。
 */
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    name: 'cover',
    component: () => import('../views/CoverView.vue'),
    meta: { title: '封面' }
  },
  {
    path: '/image',
    name: 'image',
    component: () => import('../views/ImageWorkspace.vue'),
    meta: { title: '图片识别' }
  },
  {
    // 2026-11-24：`/cascade` 不再是一个独立页面。
    // 用户 m09215：「我不是说把异构双引擎变成普通的图像识别吗」——
    // 依据 m06984「普通的图片识别换成异构双引擎」，它是**同一个功能换引擎**，
    // 不是新增平行功能。它的五项强度明细已并入图片页。
    // 这里留一条**重定向**而不是直接删掉路由：老链接/书签点进来会落到正确的地方，
    // 而不会被 catch-all 丢回封面（用户会以为是"坏了"）。
    path: '/cascade',
    redirect: '/image'
  },
  {
    path: '/camera',
    name: 'camera',
    component: () => import('../views/CameraView.vue'),
    meta: { title: '摄像头实时' }
  },
  {
    path: '/video',
    name: 'video',
    component: () => import('../views/VideoView.vue'),
    meta: { title: '视频文件' }
  },
  {
    // 历史统计独立成页（用户 m08707：「历史统计可以单独开个小页面给他，
    // 一次性看所有模式的数据」）。原先它嵌在图片页右栏，是三层盒子套盒子的来源之一。
    path: '/history',
    name: 'history',
    component: () => import('../views/HistoryView.vue'),
    meta: { title: '历史统计' }
  },
  {
    path: '/about',
    name: 'about',
    component: () => import('../views/AboutView.vue'),
    meta: { title: '关于 2.0 beta' }
  },
  { path: '/:pathMatch(.*)*', redirect: '/' }
]

const router = createRouter({
  history: createWebHashHistory(),
  routes,
  scrollBehavior: () => ({ top: 0 })
})

export default router
