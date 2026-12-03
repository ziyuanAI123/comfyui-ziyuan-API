"""Process-local background jobs for submit/fetch nodes."""

import hashlib
import os
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass


@dataclass
class Job:
    kind: str
    task_id: str
    api_key_digest: bytes
    api_key: str
    cancel: threading.Event
    upstream_task_id: str = ""
    query_url: str = ""
    status: str = "SUBMITTING"
    result: object = None
    error: object = None
    created_at: float = 0.0
    future: object = None
    retrieved: bool = False


_executors = {kind: ThreadPoolExecutor(max_workers=3, thread_name_prefix=f"ziyuan-{kind}")
              for kind in ("image", "video")}
_jobs = {}
_task_queues = {kind: [] for kind in _executors}
_fetching = set()
_lock = threading.Lock()


class BatchResults(list):
    def __init__(self, values, report=""):
        super().__init__(values)
        self.report = report


def resolve_api_key(api_key):
    key = (str(api_key or "").strip() or os.environ.get("ZIYUAN_API_KEY", "").strip())
    if not key:
        raise ValueError("请填写 API Key，或设置 ZIYUAN_API_KEY 环境变量。")
    return key


def _api_key_digest(api_key):
    return hashlib.sha256(resolve_api_key(api_key).encode("utf-8")).digest()


def submit(kind, operation, api_key, batch_id=None, *, upstream_task_id="", query_url=""):
    """Queue post-submission polling/downloading work for a worker thread.

    The caller must perform the initial billable POST in ComfyUI's execution
    thread before calling this function. This mirrors KR's async lifecycle:
    submission is visible immediately, while the worker only polls/downloads.
    """
    if kind not in _executors:
        raise ValueError(f"不支持的异步任务类型：{kind}")
    key = resolve_api_key(api_key)
    cancel = threading.Event()
    task_id = uuid.uuid4().hex
    job = Job(kind, task_id, _api_key_digest(key), key, cancel,
              str(upstream_task_id or ""), str(query_url or ""), created_at=time.time())

    def check_cancel():
        if cancel.is_set():
            raise InterruptedError("本地异步任务已停止等待；服务器任务可能仍在运行。")

    with _lock:
        _jobs[task_id] = job
        _task_queues[kind].append(task_id)
    job.future = _executors[kind].submit(_run_job, job, operation, check_cancel)
    return task_id


def _run_job(job, operation, check_cancel):
    with _lock:
        job.status = "RUNNING"
    try:
        result = operation(check_cancel)
    except BaseException as exc:
        with _lock:
            job.status = "FAILED"
            job.error = exc
        raise
    with _lock:
        job.status = "DONE"
        job.result = result
    return result


def fetch_queue(kind, check_cancel, max_wait=300, api_key=None):
    if kind not in _task_queues:
        raise ValueError(f"不支持的异步任务类型：{kind}")
    key_digest = _api_key_digest(api_key) if api_key is not None else None
    with _lock:
        if kind in _fetching:
            raise RuntimeError(f"同一类型的结果正在获取，请等待本次获取结束。")
        task_ids = [task_id for task_id in _task_queues[kind]
                    if key_digest is None or (task_id in _jobs and _jobs[task_id].api_key_digest == key_digest)]
        if not task_ids:
            label = "图片" if kind == "image" else "视频"
            suffix = "该 API密钥下" if key_digest is not None else ""
            raise ValueError(f"异步{label}队列为空：{suffix}没有待获取任务，请先执行对应的异步提交节点。")
        _task_queues[kind] = [task_id for task_id in _task_queues[kind] if task_id not in task_ids]
        selected = [(task_id, _jobs[task_id]) for task_id in task_ids if task_id in _jobs]
        _fetching.add(kind)

    deadline = time.monotonic() + max(0, max_wait)
    results, failures, pending = [], [], []
    queue_updated = False
    try:
        for index, (task_id, job) in enumerate(selected, 1):
            while job.status not in ("DONE", "FAILED") and time.monotonic() < deadline:
                check_cancel()
                time.sleep(min(0.2, max(0, deadline - time.monotonic())))

            if job.status not in ("DONE", "FAILED"):
                pending.append(task_id)
                continue
            if job.status == "DONE":
                results.append(job.result)
            else:
                exc = job.error or RuntimeError("异步任务失败，但未记录错误信息。")
                detail = str(exc).replace(job.api_key, "[REDACTED]")
                failures.append(f"第{index}项失败：{detail}")

        report = (f"本次{len(selected)}项：成功{len(results)}，失败{len(failures)}，等待中{len(pending)}。"
                  "未完成任务保留到下次获取；获取不会重新提交生成。")
        if failures:
            report += "\n" + "\n".join(failures)

        with _lock:
            _task_queues[kind] = pending + _task_queues[kind]
            for task_id, job in selected:
                if task_id not in pending:
                    job.retrieved = True
                    _jobs.pop(task_id, None)
        queue_updated = True

        if not results:
            if pending:
                raise TimeoutError(report)
            raise RuntimeError(report)
        return BatchResults(results, report if failures or pending else "")
    except BaseException:
        if not queue_updated:
            with _lock:
                unresolved = [task_id for task_id, job in selected if not job.retrieved]
                _task_queues[kind] = unresolved + _task_queues[kind]
        raise
    finally:
        with _lock:
            _fetching.discard(kind)


def fetch_batch(kind, check_cancel, api_key=None, max_wait=300):
    """Fetch queued tasks, optionally scoped to the submit-time API key."""
    return fetch_queue(kind, check_cancel, max_wait, api_key)


def fetch(task_id, kind, check_cancel, api_key):
    with _lock:
        job = _jobs.get(task_id.strip())
    if job is None:
        raise ValueError("找不到本地异步任务：请先执行同一次 ComfyUI 运行中的提交节点。重启后本地记录失效。")
    if job.kind != kind:
        raise ValueError("任务类型不匹配：图片任务使用图片获取节点，视频任务使用视频获取节点。")
    if job.api_key_digest != _api_key_digest(api_key):
        raise ValueError("API密钥与提交该任务时使用的密钥不一致。")
    try:
        return _wait(job, check_cancel)
    finally:
        if job.status in ("DONE", "FAILED"):
            job.retrieved = True
            with _lock:
                queue = _task_queues[kind]
                if task_id in queue:
                    queue.remove(task_id)


def _wait(job, check_cancel):
    while True:
        check_cancel()
        if job.status == "DONE":
            return job.result
        if job.status == "FAILED":
            raise job.error or RuntimeError("异步任务失败，但未记录错误信息。")
        time.sleep(0.2)
