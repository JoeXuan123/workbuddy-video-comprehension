/**
 * jobs.mjs — 后台任务登记处。
 *
 * MCP 的一次工具调用有时限，而"下载 + 扫描"一条长视频可能要几分钟。做法：
 * 同一组参数只起一个任务；调用方等到"软期限"还没完就先回"准备中"，任务继续在后台跑；
 * 下一次同样的调用会接到同一个任务上，不会重新下载。
 */
export function createJobs({ ttlMs = 30 * 60_000, maxKept = 16 } = {}) {
  const jobs = new Map();

  /** 取得（或创建）一个任务。start 收到 { update(message, fraction?) }。 */
  function get(key, start) {
    let job = jobs.get(key);
    if (job && job.state === 'error' && Date.now() - job.doneAt > 20_000) { jobs.delete(key); job = null; }
    if (job && job.state === 'done' && Date.now() - job.doneAt > ttlMs) { jobs.delete(key); job = null; }
    if (job) return job;

    job = { key, state: 'running', message: '启动中…', at: Date.now(), doneAt: 0, fraction: null };
    job.promise = Promise.resolve()
      .then(() => start({
        update: (message, fraction) => {
          if (message) job.message = message;
          if (Number.isFinite(fraction)) job.fraction = fraction;
        },
      }))
      .then(
        (value) => { job.state = 'done'; job.value = value; job.doneAt = Date.now(); return value; },
        (error) => { job.state = 'error'; job.error = error; job.doneAt = Date.now(); return undefined; },
      );
    jobs.set(key, job);

    // 已结束的任务只留最近若干个（结果图已落盘，过期后重算也有扫描缓存，很快）
    const finished = [...jobs.values()].filter((j) => j.state !== 'running').sort((a, b) => b.doneAt - a.doneAt);
    for (const old of finished.slice(maxKept)) jobs.delete(old.key);
    return job;
  }

  /** 最多等 softMs；没完也返回当前任务对象（state 仍是 running）。 */
  async function wait(job, softMs) {
    if (!job || job.state !== 'running' || !(softMs > 0)) return job;
    let timer;
    await Promise.race([job.promise, new Promise((resolve) => { timer = setTimeout(resolve, softMs); })]);
    clearTimeout(timer);
    return job;
  }

  return { get, wait, size: () => jobs.size };
}
