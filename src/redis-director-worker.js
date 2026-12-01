/**
 * redis-director-worker.js — Redis Stream 版异步 Director 消费者
 *
 * - 任务在 Redis Stream 里，服务重启不会丢；
 * - 处理成功才 XACK；失败留在 PEL，由 XAUTOCLAIM 回收；
 * - 超过重试上限进死信 Stream；
 * - payload 带 eventId，analyze 内部的 StateManager / MemoryStore 都做幂等。
 *
 * 注意：当前是单 consumer 顺序消费。多 worker 部署时还需要按 userId 分区
 * （每用户一个 Stream 或用户级锁）才能保证同一用户的 Director 严格有序。
 */

export function startRedisDirectorWorker({
  runtime,
  director,
  consumer = `worker-${process.pid}`,
  block = 5000,
  count = 5,
  recoverIntervalMs = 15_000,
  // 大于常见 Director 长尾耗时；配合 inFlight 集合防止「还在执行就被认领」
  minIdleMs = 300_000,
  maxAttempts = 3,
  onError = (err) => console.warn(`[redis-director] 分析失败：${err?.message ?? err}`),
} = {}) {
  let stopped = false;
  let loopPromise = null;
  let recoverTimer = null;
  const inFlight = new Set();
  const recoverConsumer = `${consumer}:recovery`;

  async function processTask(task) {
    if (!task?.payload) {
      await runtime.ackDirectorTask(task.id);
      return;
    }
    // 进程内 in-flight 保护：即使 XAUTOCLAIM 认领了长任务，也不会重复 analyze
    if (inFlight.has(task.id)) return;
    inFlight.add(task.id);
    try {
      await director.analyze(task.payload);
      await runtime.ackDirectorTask(task.id);
    } catch (err) {
      onError(err);
      // 不 ACK：保留在 PEL，等待 XAUTOCLAIM 重试
    } finally {
      inFlight.delete(task.id);
    }
  }

  async function recover() {
    try {
      // 用独立 consumer 认领 PEL，避免与正常 XREADGROUP 消费流混在一起
      const tasks = await runtime.recoverDirectorTasks({
        consumer: recoverConsumer, minIdleMs, count, maxAttempts,
        skipIds: [...inFlight],
      });
      for (const task of tasks) await processTask(task);
    } catch (err) {
      onError(err);
    }
  }

  async function loop() {
    // 启动即回收上次崩溃遗留的 PEL 任务
    await recover();
    recoverTimer = setInterval(() => { recover().catch(() => {}); }, recoverIntervalMs);
    recoverTimer.unref?.();

    while (!stopped) {
      let tasks = [];
      try {
        tasks = await runtime.readDirectorTasks({ consumer, block, count });
      } catch (err) {
        onError(err);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      for (const task of tasks) await processTask(task);
    }
  }

  return {
    start() {
      if (!loopPromise) loopPromise = loop();
      return loopPromise;
    },
    async stop() {
      stopped = true;
      if (recoverTimer) clearInterval(recoverTimer);
      if (loopPromise) await loopPromise;
    },
  };
}
