/**
 * redis-director-worker.js — Redis Stream 版异步 Director 消费者
 *
 * 与进程内队列的区别：
 * - 任务在 Redis Stream 里，服务重启不会丢；
 * - 处理成功才 XACK；失败留在 PEL，可被后续恢复逻辑重投；
 * - payload 带 eventId，analyze 内部的 StateManager / MemoryStore 都做幂等。
 */

export function startRedisDirectorWorker({
  runtime,
  director,
  consumer = `worker-${process.pid}`,
  block = 5000,
  count = 5,
  onError = (err) => console.warn(`[redis-director] 分析失败：${err?.message ?? err}`),
} = {}) {
  let stopped = false;
  let loopPromise = null;

  async function loop() {
    while (!stopped) {
      let tasks = [];
      try {
        tasks = await runtime.readDirectorTasks({ consumer, block, count });
      } catch (err) {
        onError(err);
        // 避免 Redis 短暂不可用时忙循环
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      for (const task of tasks) {
        if (!task?.payload) {
          await runtime.ackDirectorTask(task.id);
          continue;
        }
        try {
          await director.analyze(task.payload);
          await runtime.ackDirectorTask(task.id);
        } catch (err) {
          onError(err);
          // 不 ACK：保留在 PEL，等待重试/人工恢复
        }
      }
    }
  }

  return {
    start() {
      if (!loopPromise) loopPromise = loop();
      return loopPromise;
    },
    async stop() {
      stopped = true;
      if (loopPromise) await loopPromise;
    },
  };
}
