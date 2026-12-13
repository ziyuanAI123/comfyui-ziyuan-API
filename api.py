from __future__ import annotations

import base64
import io
import json
import math
import os
import time
from pathlib import Path
from urllib.parse import quote, urljoin, urlsplit

import requests
from PIL import Image
from urllib3.util import Timeout


BANANA_MODELS = ("T香蕉2", "T香蕉2.1", "T香蕉3", "T香蕉pro")
BANANA_RATIOS = ("1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9")
IMAGE_MODELS = ("gpt-image-2", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2-super", *BANANA_MODELS)
VIDEO_MODEL = "omni-flash-components"
SEEDANCE_MINI_MODEL = "doubao-seedance-2.0-mini"
QIAOMO_MODELS = ("doubao-seedance-2.0", SEEDANCE_MINI_MODEL, "doubao-seedance-2.5")
DONE = {"succeeded", "success", "completed", "finished", "done"}
FAILED = {"failed", "failure", "error", "cancelled", "canceled", "expired"}


class GatewayHTTPError(RuntimeError):
    def __init__(self, message, status_code=None):
        super().__init__(message)
        self.status_code = status_code


def task_field(body, *names):
    if not isinstance(body, dict):
        return None
    for name in names:
        if body.get(name) is not None:
            return body[name]
    for name in ("data", "task", "result"):
        value = task_field(body.get(name), *names)
        if value is not None:
            return value
    return None


def media_sources(body):
    """Read output fields only; never mistake echoed reference images for output."""
    def visit(value):
        if isinstance(value, list):
            # Separate list entries are separate requested results, even if identical.
            return [source for item in value for source in visit(item)]
        elif isinstance(value, dict):
            # Gateways can repeat the same results under several compatibility aliases.
            for name in ("data", "result", "output", "images", "videos"):
                sources = visit(value.get(name))
                if sources:
                    return sources
            for name in ("url", "image_url", "video_url", "b64_json"):
                item = value.get(name)
                if isinstance(item, str) and item:
                    return [item]
                elif isinstance(item, dict):
                    sources = visit(item)
                    if sources:
                        return sources
            sources = []
            for candidate in value.get("candidates", []):
                for part in candidate.get("content", {}).get("parts", []):
                    if part.get("thought"):
                        continue
                    inline = part.get("inlineData", part.get("inline_data", {}))
                    mime = inline.get("mimeType", inline.get("mime_type", ""))
                    if mime.startswith("image/") and inline.get("data"):
                        sources.append(f"data:{mime};base64,{inline['data']}")
                    elif str(part.get("text", "")).strip().startswith(("https://", "http://")):
                        sources.append(part["text"].strip())
            return sources
        elif isinstance(value, str) and value.startswith(("https://", "http://", "data:", "/")):
            return [value]
        return []

    return visit(body)


def validate_size(value):
    parts = value.strip().lower().replace("×", "x").split("x")
    if len(parts) != 2 or not all(p.strip().isdigit() for p in parts):
        raise ValueError("尺寸请填写宽x高，例如 1024x1024。")
    width, height = map(int, parts)
    if min(width, height) <= 0:
        raise ValueError("图片或视频宽高必须大于 0。")
    return f"{width}x{height}"


def reference_file(index, source):
    header, _, encoded = source.partition(",")
    if header == "data:image/jpeg;base64":
        extension, mime = "jpg", "image/jpeg"
    elif header == "data:image/png;base64":
        extension, mime = "png", "image/png"
    else:
        raise ValueError("参考图必须由 IMAGE 输入提供。")
    raw = base64.b64decode(encoded, validate=True)
    # Match KR's image-edit upload behavior: accept large IMAGE inputs, but
    # keep the transmitted reference's longest edge within 2048 pixels.
    with Image.open(io.BytesIO(raw)) as image:
        if max(image.size) > 2048:
            image.thumbnail((2048, 2048), Image.Resampling.LANCZOS)
            buffer = io.BytesIO()
            image.convert("RGB").save(buffer, format="JPEG", quality=95, subsampling=0)
            raw = buffer.getvalue()
            extension, mime = "jpg", "image/jpeg"
    return f"reference-{index}.{extension}", raw, mime


class ZiyuanClient:
    def __init__(self, base_url, api_key, timeout, check_cancel=lambda: None, bypass_proxy=True, poll_interval=3):
        self.base_url = base_url.strip().rstrip("/")
        if self.base_url.endswith("/v1"):
            self.base_url = self.base_url[:-3]
        parsed = urlsplit(self.base_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc or parsed.username or parsed.query or parsed.fragment:
            raise ValueError("API 地址必须是完整的 HTTP(S) 地址。")
        self.api_key = (api_key.strip() or os.environ.get("ZIYUAN_API_KEY", "")).strip()
        if not self.api_key:
            raise ValueError("请填写 API Key，或设置 ZIYUAN_API_KEY 环境变量。")
        if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("最大等待秒数必须是正数；密钥文本请连接到「API密钥」，不要连接到「最大等待秒数」。")
        self.deadline = time.monotonic() + timeout
        self.check_cancel = check_cancel
        self.poll_interval = poll_interval
        self.session = requests.Session()
        self.session.trust_env = not bypass_proxy

    def close(self):
        self.session.close()

    def _remaining(self):
        self.check_cancel()
        seconds = self.deadline - time.monotonic()
        if seconds <= 0:
            raise TimeoutError("等待接口超时；已提交的任务可能仍在服务器运行。")
        return seconds

    def _headers(self, url):
        target, origin = urlsplit(url), urlsplit(self.base_url)
        if (target.scheme, target.netloc) == (origin.scheme, origin.netloc):
            return {"Authorization": f"Bearer {self.api_key}"}
        return {}

    def _check_response(self, response):
        if not response.ok:
            detail = response.text[:800].replace(self.api_key, "[REDACTED]")
            raise GatewayHTTPError(f"HTTP {response.status_code}: {detail}", response.status_code)

    def _json(self, method, endpoint, payload=None, files=None):
        url = self.base_url + endpoint
        if files:
            # Keep multipart fields as one ordered scalar entry each. The
            # relay parses repeated form fields literally, so sending a
            # mapping or a mutable caller payload can make a field such as
            # prompt appear more than once.
            fields = []
            for name, value in (payload or {}).items():
                if isinstance(value, (dict, list)):
                    value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
                fields.append((str(name), str(value)))
            request_body = {"data": fields, "files": files}
        else:
            request_body = {"json": payload}
        try:
            remaining = self._remaining()
            # urllib3 also uses connect_timeout while writing the request body.
            # Allow large POST uploads the remaining budget, including response wait.
            timeout = Timeout(total=remaining, connect=remaining if method == "POST" else min(15, remaining))
            with self.session.request(
                method, url, headers={**self._headers(url), "Accept": "application/json"},
                **request_body, timeout=timeout,
                allow_redirects=False,
            ) as response:
                self._check_response(response)
                if 300 <= response.status_code < 400:
                    raise RuntimeError("API 请求发生重定向，请检查 API 地址。")
                body = response.json()
        except requests.Timeout as exc:
            raise TimeoutError("接口连接、上传或响应超时；请求没有自动重发，请先查看网站任务记录。") from exc
        except requests.ConnectionError as exc:
            raise RuntimeError("接口连接中断，可能为上传超时或网络异常；请求没有自动重发，请先查看网站任务记录。") from exc
        error = task_field(body, "error")
        if error or (isinstance(body, dict) and body.get("success") is False):
            detail = str(error or body.get("message") or "接口返回失败")
            raise RuntimeError(detail[:800].replace(self.api_key, "[REDACTED]"))
        return body

    def generate(self, kind, payload):
        submission = self.submit_generation(kind, payload)
        return self.finish_generation(kind, payload, submission)

    def submit_generation(self, kind, payload):
        # Multipart conversion below must never modify the object retained by
        # the asynchronous worker for later status polling.
        payload = dict(payload)
        endpoint = "/v1/videos" if kind == "video" else (
            "/v1/images/edits" if payload.get("image") else "/v1/images/generations"
        )
        files = None
        if kind == "image" and payload.get("model") in ("gpt-image-2-super", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst") and payload.get("image"):
            references = payload["image"]
            if isinstance(references, str):
                references = [references]
            # These edit endpoints require image files; JSON data URIs fail upstream.
            field = "image" if len(references) == 1 else "image[]"
            files = []
            for index, source in enumerate(references, 1):
                files.append((field, reference_file(index, source)))
            payload = {key: value for key, value in payload.items() if key != "image"}
        if kind == "video" and payload.get("model") in QIAOMO_MODELS:
            files = []
            for index, source in enumerate(payload.get("images", []), 1):
                reference = reference_file(index, source)
                if not 0 < len(reference[1]) <= 10 * 1024 * 1024:
                    raise ValueError("Seedance 每张参考图须大于 0 且不超过 10 MiB。")
                field = ("first_frame", "last_frame")[index - 1] if payload.get("_frame_mode") else "input_reference"
                files.append((field, reference))
            for index, raw in enumerate(payload.get("_video_files", []), 1):
                if not raw or len(raw) > 50 * 1024 * 1024:
                    raise ValueError("每段参考视频须大于0且不超过50 MiB。")
                files.append(("input_video", (f"video-{index}.mp4", raw, "video/mp4")))
            for index, raw in enumerate(payload.get("_audio_files", []), 1):
                if not raw or len(raw) > 15 * 1024 * 1024:
                    raise ValueError("每段参考音频须大于0且不超过15 MiB。")
                files.append(("input_audio", (f"audio-{index}.wav", raw, "audio/wav")))
            payload = {key: value for key, value in payload.items() if key not in ("images", "_frame_mode", "_video_files", "_audio_files")}
            if files:
                payload["metadata"] = json.dumps(payload["metadata"], ensure_ascii=False)
        body = self._json("POST", endpoint, payload, files=files)
        return body

    def finish_generation(self, kind, payload, body):
        task_id = task_field(body, "task_id", "taskId", "id")
        try:
            while True:
                self._remaining()
                status = str(task_field(body, "status", "state", "task_status", "taskStatus") or "").lower()
                if status in FAILED:
                    message = task_field(body, "message", "fail_reason", "error") or status
                    raise RuntimeError(f"生成失败：{str(message)[:800].replace(self.api_key, '[REDACTED]')}")
                sources = media_sources(body)
                if sources and (not status or status in DONE):
                    return sources, str(task_id or "")
                if status in DONE:
                    if kind == "video" and task_id:
                        return [self.base_url + f"/v1/videos/{quote(str(task_id), safe='')}/content"], str(task_id)
                    raise RuntimeError("任务已完成，但接口没有返回图片或视频。")
                if not task_id:
                    raise RuntimeError("接口未返回可识别的媒体结果或任务 ID。")
                # Short waits allow ComfyUI's Cancel button to interrupt polling.
                self._wait_poll_interval()
                # Image task status uses the dedicated async task endpoint for
                # all image models, matching the reference KR implementation.
                path = "videos" if kind == "video" else "images/tasks"
                endpoint = f"/v1/{path}/{quote(str(task_id), safe='')}"
                body = self._video_status(endpoint) if kind == "video" else self._json("GET", endpoint)
        except (RuntimeError, TimeoutError) as exc:
            raise type(exc)(f"{exc}\n任务 ID：{task_id or '未返回'}") from exc

    def _wait_poll_interval(self):
        for _ in range(max(1, int(self.poll_interval * 2))):
            time.sleep(min(0.5, self._remaining()))

    def _video_status(self, endpoint):
        # Retry only read-only status queries, never the billable submission.
        for attempt in range(4):
            try:
                return self._json("GET", endpoint)
            except (RuntimeError, TimeoutError) as exc:
                transient = (isinstance(exc, GatewayHTTPError) and exc.status_code in (408, 429, 500, 502, 503, 504)
                             or isinstance(exc.__cause__, (requests.ConnectionError, requests.Timeout)))
                if not transient or attempt == 3:
                    raise
                self._wait_poll_interval()

    def _download(self, source):
        url = urljoin(self.base_url + "/", source)
        for _ in range(6):
            if urlsplit(url).scheme not in ("http", "https"):
                raise ValueError("下载地址必须使用 HTTP(S)。")
            response = self.session.get(
                url, headers=self._headers(url), stream=True, allow_redirects=False,
                timeout=(min(15, self._remaining()), min(60, self._remaining())),
            )
            if response.status_code in (301, 302, 303, 307, 308):
                location = response.headers.get("Location")
                response.close()
                if not location:
                    raise RuntimeError("下载重定向缺少地址。")
                url = urljoin(url, location)
                continue
            try:
                self._check_response(response)
            except Exception:
                response.close()
                raise
            return response
        raise RuntimeError("下载重定向次数过多。")

    def image_bytes(self, source):
        if source.startswith("data:"):
            return base64.b64decode(source.split(",", 1)[1], validate=True)
        if not source.startswith(("https://", "http://", "/")):
            return base64.b64decode(source, validate=True)
        with self._download(source) as response:
            result = bytearray()
            for chunk in response.iter_content(1024 * 1024):
                self._remaining()
                result.extend(chunk)
            return bytes(result)

    def save_video(self, source, destination):
        destination = Path(destination)
        partial = destination.with_suffix(".part")
        try:
            with self._download(source) as response:
                # Some gateways return a URL object from the content endpoint.
                if "json" in response.headers.get("Content-Type", "").lower():
                    sources = media_sources(response.json())
                    if not sources or sources[0] == source:
                        raise RuntimeError("视频内容接口没有返回可下载的视频。")
                    with self._download(sources[0]) as media:
                        self._write_stream(media, partial)
                else:
                    self._write_stream(response, partial)
            partial.replace(destination)
        finally:
            partial.unlink(missing_ok=True)

    def _write_stream(self, response, path):
        content_type = response.headers.get("Content-Type", "").lower()
        if "text/" in content_type or "json" in content_type:
            raise RuntimeError("下载接口返回了文本，未返回视频文件。")
        with path.open("wb") as target:
            for chunk in response.iter_content(1024 * 1024):
                self._remaining()
                target.write(chunk)
        expected = response.headers.get("Content-Length")
        actual = path.stat().st_size
        if not actual or (expected and not response.headers.get("Content-Encoding") and actual != int(expected)):
            raise RuntimeError("视频下载为空或不完整。")
