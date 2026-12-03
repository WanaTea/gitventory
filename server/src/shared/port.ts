/**
 * 服务端端口相关的共享常量。
 *
 * 为什么收在这里：端口在四处被引用 —— 服务端默认值、`scripts/start.mjs` 的启动日志与探测、
 * `web/vite.config.ts` 的开发代理目标、以及各类文档。此前每处各写一个 8787，
 * 改端口时很容易漏掉 vite 代理，表现为「后端起来了但前端所有请求 502」，排查成本很高。
 *
 * 运行时仍以环境变量 `PORT` 为准；这里的值只是**未配置时的默认端口**。
 */
export const DEFAULT_PORT = 22222;

/** 开发模式下 vite 的端口（与后端不同，靠 /api 代理转发） */
export const DEFAULT_DEV_PORT = 5173;
