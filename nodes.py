from __future__ import annotations

import base64
import io
import math
import re
import uuid
import wave
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

import numpy as np
import torch
from PIL import Image, ImageOps

from .api import IMAGE_MODELS, BANANA_MODELS, BANANA_RATIOS, VIDEO_MODEL, SEEDANCE_MINI_MODEL, QIAOMO_MODELS, ZiyuanClient, task_field, validate_size
from . import jobs


RATIOS = ["自动", "1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"]


def common_inputs(timeout):
    return {
        "种子": ("INT", {"default": 0, "min": 0, "max": 2147483647, "control_after_generate": True,
                         "tooltip": "随请求发送给接口。固定种子可用于对照，复现效果取决于模型。"}),
        "最大等待秒数": ("INT", {"default": timeout, "min": 30, "max": 7200}),
        "API密钥": ("STRING", {"default": "", "tooltip": "可留空使用 ZIYUAN_API_KEY 环境变量；填入的密钥会随工作流保存。"}),
        "API地址": ("STRING", {"default": "https://ziyuanai.cn"}),
        "绕过代理": ("BOOLEAN", {"default": True}),
    }


def validate_api_inputs(API密钥=None, 最大等待秒数=None):
    if 最大等待秒数 is not None and (type(最大等待秒数) not in (int, float)
            or not math.isfinite(最大等待秒数) or 最大等待秒数 <= 0):
        return "最大等待秒数必须是正数；密钥文本请连接到「API密钥」，不要连接到「最大等待秒数」。"
    # Linked values are unavailable during ComfyUI's queue validation.
    if API密钥 is not None:
        try:
            jobs.resolve_api_key(API密钥)
        except ValueError:
            return "API密钥为空：请填写密钥或将密钥文本连接到「API密钥」，不要连接到「最大等待秒数」；也可设置 ZIYUAN_API_KEY。"
    return True


def reference_inputs(limit=14):
    return {f"参考图{i}": ("IMAGE",) for i in range(1, limit + 1)}


def selected_ratio(label, inputs, fallback):
    if label not in RATIOS:
        raise ValueError("请选择有效的比例。")
    if label == "自动":
        label = fallback
        for i in range(1, 15):
            image = inputs.get(f"参考图{i}", inputs.get(f"图片{i}"))
            if image is not None:
                if image.ndim != 4 or min(image.shape[1:3]) <= 0:
                    raise ValueError("参考图形状无效。")
                ratio = image.shape[2] / image.shape[1]
                return ratio
    width, height = map(int, label.split(":"))
    return width / height


def image_size(ratio, resolution):
    pixels = {"1K": 1024 ** 2, "2K": 2048 ** 2, "4K": 3840 * 2160}[resolution]
    width, height = math.sqrt(pixels * ratio), math.sqrt(pixels / ratio)
    scale = min(1, 3840 / max(width, height))
    # Round down to preserve the pixel and long-edge ceilings.
    return f"{max(16, int(width * scale / 16) * 16)}x{max(16, int(height * scale / 16) * 16)}"


def video_size(ratio, resolution):
    short_edge = {"720p": 720, "1080p": 1080}[resolution]
    width, height = (short_edge * ratio, short_edge) if ratio >= 1 else (short_edge, short_edge / ratio)
    return f"{max(2, round(width / 2) * 2)}x{max(2, round(height / 2) * 2)}"


def collect_references(inputs, limit=14):
    references = []
    for i in range(1, limit + 1):
        image = inputs.get(f"参考图{i}", inputs.get(f"图片{i}"))
        if image is None:
            continue
        if image.ndim != 4 or image.shape[-1] not in (1, 3, 4):
            raise ValueError(f"参考图{i} 不是有效的 ComfyUI IMAGE。")
        for frame in image.detach().cpu().clamp(0, 1):
            if len(references) >= limit:
                raise ValueError(f"参考图总数超过 {limit} 张（包括每个 IMAGE 输入中的全部批次）。")
            array = (frame.numpy() * 255).round().astype(np.uint8)
            if array.shape[-1] == 1:
                array = array[:, :, 0]
            buffer = io.BytesIO()
            Image.fromarray(array).convert("RGB").save(buffer, format="JPEG", quality=95, subsampling=0)
            references.append("data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode("ascii"))
    return references


def check_cancel():
    import comfy.model_management
    comfy.model_management.throw_exception_if_processing_interrupted()


def submitted_task_info(client, kind, payload, submission):
    task_id = str(task_field(submission, "task_id", "taskId", "id") or "")
    if not task_id:
        return "", ""
    if kind == "video":
        path = "videos"
    else:
        path = "images/tasks"
    return task_id, f"{client.base_url}/v1/{path}/{quote(task_id, safe='')}"


class ZiyuanImageNode:
    VALIDATE_INPUTS = staticmethod(validate_api_inputs)
    CATEGORY = "ziyuanAI"
    FUNCTION = "run"
    RETURN_TYPES = ("IMAGE", "STRING")
    RETURN_NAMES = ("图像", "状态")
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "提示词": ("STRING", {"multiline": True, "default": ""}),
                "模型": (list(IMAGE_MODELS), {"ziyuan_banana_models": list(BANANA_MODELS), "ziyuan_banana_ratios": list(BANANA_RATIOS)}),
                "比例": (RATIOS, {"default": "自动", "tooltip": "自动沿用第一张参考图比例；T香蕉取最接近的支持比例；无参考图时为 1:1。"}),
                "分辨率": (["1K", "2K", "4K"], {"default": "2K"}),
                "质量": (["自动", "高", "中等", "低"], {"default": "自动"}),
                "输出格式": (["自动", "png", "jpeg", "webp"], {"default": "自动"}),
                "生成数量": ("INT", {"default": 1, "min": 1, "max": 10,
                                    "tooltip": "gpt-image-2 按数量逐张提交并合并输出，每张单独计费；T香蕉每次提交一个任务。"}),
                **common_inputs(1200),
            },
            "optional": reference_inputs(),
        }

    def run(self, 提示词, 模型, 比例, 分辨率, 质量, 输出格式, 生成数量, 种子, 最大等待秒数, API密钥, API地址, 绕过代理, **kwargs):
        ratio = selected_ratio(比例, kwargs, "1:1")
        if 模型 in BANANA_MODELS:
            if 分辨率 not in ("1K", "2K", "4K"):
                raise ValueError("T香蕉分辨率须为 1K、2K 或 4K。")
            if 比例 == "自动":
                size = min(BANANA_RATIOS, key=lambda label: abs(math.log(ratio / selected_ratio(label, {}, "1:1"))))
            else:
                size = 比例
            return self.generate(提示词, API密钥, API地址, 最大等待秒数, 种子, 模型, size, 生成数量,
                                 _quality=分辨率, _bypass_proxy=绕过代理, **kwargs)
        size = image_size(ratio, 分辨率)
        quality = {"自动": None, "高": "high", "中等": "medium", "低": "low"}[质量]
        return self.generate(提示词, API密钥, API地址, 最大等待秒数, 种子, 模型, size, 生成数量,
                             _quality=quality, _output_format=None if 输出格式 == "自动" else 输出格式,
                             _bypass_proxy=绕过代理, **kwargs)

    def generate(self, prompt, api_key, api_base_url, 超时秒数, 重新生成编号, model, size, n, **kwargs):
        if model not in IMAGE_MODELS:
            raise ValueError("请选择支持的图片模型。")
        if type(n) is not int or not 1 <= n <= 10:
            raise ValueError("图片生成数量须为 1–10 的整数。")
        banana = model in BANANA_MODELS
        if banana:
            if n != 1:
                raise ValueError("T香蕉每个任务只能生成 1 张图片。")
            if size not in BANANA_RATIOS:
                raise ValueError("T香蕉不支持此比例，请选择节点提供的比例。")
            if kwargs.get("_quality", "1K") not in ("1K", "2K", "4K"):
                raise ValueError("T香蕉分辨率须为 1K、2K 或 4K。")
            if kwargs.get("_output_format"):
                raise ValueError("T香蕉输出格式由模型决定。")
        refs = collect_references(kwargs)
        prompt = resolve_prompt_references(prompt, kwargs, len(refs))
        if not prompt.strip() and not refs:
            raise ValueError("请输入提示词或连接参考图。")
        payload = {"model": model, "prompt": prompt, "size": size if banana else validate_size(size), "n": n, "response_format": "url"}
        payload["seed"] = int(重新生成编号)
        if kwargs.get("_quality"):
            payload["quality"] = kwargs["_quality"]
        if kwargs.get("_output_format"):
            payload["output_format"] = kwargs["_output_format"]
        if refs:
            payload["image"] = refs[0] if len(refs) == 1 else refs
        client = ZiyuanClient(api_base_url, api_key, 超时秒数, kwargs.get("_cancel_check", check_cancel), kwargs.get("_bypass_proxy", True))
        request_count = n if model == "gpt-image-2" else 1
        per_request = n // request_count
        if kwargs.get("_async"):
            submitted = 0
            deadline = client.deadline
            try:
                # POST runs on ComfyUI's execution thread, just as in KR.
                for index in range(request_count):
                    if index:
                        client = ZiyuanClient(api_base_url, api_key, 超时秒数, kwargs.get("_cancel_check", check_cancel),
                                              kwargs.get("_bypass_proxy", True))
                        client.deadline = deadline
                    request = {**payload, "n": per_request}
                    submission = client.submit_generation("image", request)
                    upstream_task_id, query_url = submitted_task_info(client, "image", request, submission)
                    # Each accepted server task has its own worker/client: one failure
                    # must not discard other accepted results in this submission.
                    jobs.submit("image", lambda cancel, c=client, p=request, s=submission: self._finish_images(
                        c, p, 1, per_request, [s], cancel), api_key,
                        upstream_task_id=upstream_task_id, query_url=query_url)
                    submitted += 1
            except Exception as exc:
                client.close()
                if not submitted:
                    raise
                raise RuntimeError(f"已提交{submitted}/{request_count}项，可在图片异步获取节点取回已提交结果；"
                                   f"后续提交失败，未自动重发：{exc}") from exc
            return (f"图片请求已提交：{request_count}项；后台轮询与下载中，可在图片异步获取节点取回结果。",)
        return self._finish_images(client, payload, request_count, per_request)

    @staticmethod
    def _finish_images(client, payload, request_count, per_request, submissions=None, cancel=None):
        if cancel is not None:
            client.check_cancel = cancel
        model, n = payload["model"], request_count * per_request
        try:
            tensors = []
            task_ids = []
            returned_count = 0
            for index in range(request_count):
                try:
                    client._remaining()
                    sources, task_id = (client.finish_generation("image", payload, submissions[index])
                                        if submissions is not None else
                                        client.generate("image", {**payload, "n": per_request}))
                    task_ids.append(task_id or "同步返回")
                    if len(sources) < per_request:
                        raise RuntimeError(f"接口仅返回 {len(sources)}/{per_request} 张图片；任务 ID：{task_ids[-1]}；未自动补发。")
                    returned_count += len(sources)
                    selected_sources = sources if model == "T香蕉3" else sources[:per_request]
                    for source in selected_sources:
                        with Image.open(io.BytesIO(client.image_bytes(source))) as image:
                            image = ImageOps.exif_transpose(image)
                            image = image.convert("RGBA" if model == "T香蕉3" else "RGB")
                            array = np.array(image, dtype=np.float32) / 255.0
                        tensors.append(torch.from_numpy(array).unsqueeze(0))
                except (RuntimeError, TimeoutError) as exc:
                    if request_count == 1:
                        raise
                    raise type(exc)(f"{exc}\n批量生成在第 {index + 1}/{request_count} 张停止；此前已解码 {len(tensors)} 张；"
                                    f"已完成任务 ID：{', '.join(task_ids) or '无'}；未自动重发。") from exc
            if len({tuple(t.shape[1:]) for t in tensors}) != 1:
                raise RuntimeError("返回图片尺寸不一致，不能组成 IMAGE 批次；请将生成数量设为 1。")
            note = (f"；接口返回 {returned_count} 条图片结果，已完整输出全部分层图片" if model == "T香蕉3" and returned_count > 1
                    else f"；接口返回 {returned_count} 条图片结果，按请求数量输出前 {n} 张" if request_count == 1
                    else f"；接口共返回 {returned_count} 条图片结果，每次请求只输出首张") if returned_count > n else ""
            return torch.cat(tensors), f"生成完成；模型：{model}；图片：{len(tensors)}；任务 ID：{', '.join(task_ids)}{note}"
        finally:
            client.close()


class ZiyuanVideoNode:
    VALIDATE_INPUTS = staticmethod(validate_api_inputs)
    MODEL = VIDEO_MODEL
    REFERENCE_LIMIT = 14
    AUDIO_LIMIT = 0
    VIDEO_LIMIT = 0
    CATEGORY = "ziyuanAI"
    FUNCTION = "run"
    RETURN_TYPES = ("VIDEO", "STRING", "STRING")
    RETURN_NAMES = ("视频", "文件路径", "状态")
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "提示词": ("STRING", {"multiline": True, "default": ""}),
                "模型": ([VIDEO_MODEL],),
                "比例": (RATIOS, {"default": "16:9"}),
                "分辨率": (["720p", "1080p"], {"default": "720p"}),
                "时长秒数": ("INT", {"default": 5, "min": 1, "max": 60, "tooltip": "实际支持的时长以模型接口为准。"}),
                "轮询间隔秒": ("INT", {"default": 3, "min": 1, "max": 60}),
                **common_inputs(1800),
            },
            "optional": reference_inputs(),
        }

    def run(self, 提示词, 模型, 比例, 分辨率, 时长秒数, 轮询间隔秒, 种子, 最大等待秒数, API密钥, API地址, 绕过代理, **kwargs):
        size = video_size(selected_ratio(比例, kwargs, "16:9"), 分辨率)
        return self.generate(提示词, API密钥, API地址, 最大等待秒数, 种子, 模型, size, 时长秒数,
                             _bypass_proxy=绕过代理, _poll_interval=轮询间隔秒, **kwargs)

    def generate(self, prompt, api_key, api_base_url, 超时秒数, 重新生成编号, model, size, seconds, **kwargs):
        # Check VIDEO support before submitting a billable request.
        from comfy_api.input_impl import VideoFromFile  # Verify VIDEO support before submitting.
        import folder_paths

        if model != self.MODEL:
            raise ValueError(f"请选择 {self.MODEL}。")
        refs = collect_references(kwargs, self.REFERENCE_LIMIT)
        if not prompt.strip():
            raise ValueError("请输入视频提示词。")
        payload = self.build_payload(prompt, model, size, seconds, refs, **kwargs)
        if model in QIAOMO_MODELS:
            payload["metadata"]["seed"] = int(重新生成编号)
        else:
            payload["seed"] = int(重新生成编号)
        output_dir = Path(folder_paths.get_output_directory()) / "ziyuan"
        output_dir.mkdir(parents=True, exist_ok=True)
        output_path = output_dir / f"ziyuan_{uuid.uuid4().hex}.mp4"
        client = ZiyuanClient(api_base_url, api_key, 超时秒数, kwargs.get("_cancel_check", check_cancel),
                              kwargs.get("_bypass_proxy", True), kwargs.get("_poll_interval", 3))
        if kwargs.get("_async"):
            try:
                submission = client.submit_generation("video", payload)
            except Exception:
                client.close()
                raise
            upstream_task_id, query_url = submitted_task_info(client, "video", payload, submission)
            jobs.submit("video", lambda cancel: self._finish_video(
                client, payload, output_path, submission, cancel), api_key,
                upstream_task_id=upstream_task_id, query_url=query_url)
            return ("视频请求已提交；后台轮询与下载中，可在视频异步获取节点取回结果。",)
        return self._finish_video(client, payload, output_path)

    @staticmethod
    def _finish_video(client, payload, output_path, submission=None, cancel=None):
        from comfy_api.input_impl import VideoFromFile

        if cancel is not None:
            client.check_cancel = cancel
        try:
            sources, task_id = (client.finish_generation("video", payload, submission)
                                if submission is not None else client.generate("video", payload))
            client.save_video(sources[0], output_path)
            video = VideoFromFile(str(output_path))
            try:
                video.get_dimensions()
            except Exception as exc:
                output_path.unlink(missing_ok=True)
                raise RuntimeError(f"任务 {task_id or '同步返回'} 下载结果无法解码为视频。") from exc
            return video, str(output_path), f"生成完成；模型：{payload['model']}；任务 ID：{task_id or '同步返回'}"
        finally:
            client.close()

    def build_payload(self, prompt, model, size, seconds, refs, **kwargs):
        prompt = resolve_prompt_references(prompt, kwargs, len(refs))
        payload = {"model": model, "prompt": prompt, "size": validate_size(size), "seconds": seconds}
        if refs:
            payload["images"] = refs
        return payload


def collect_audio(inputs, limit, max_duration):
    files = []
    for i in range(1, limit + 1):
        audio = inputs.get(f"参考音频{i}")
        if audio is None:
            continue
        if not isinstance(audio, dict):
            raise ValueError(f"参考音频{i} 须为 ComfyUI AUDIO。")
        waveform, rate = audio.get("waveform"), audio.get("sample_rate")
        if (not isinstance(waveform, torch.Tensor) or waveform.ndim != 3 or min(waveform.shape) <= 0
                or waveform.shape[1] not in (1, 2) or type(rate) is not int or rate <= 0):
            raise ValueError(f"参考音频{i} 须为有效的单声道或双声道 ComfyUI AUDIO。")
        if len(files) + waveform.shape[0] > limit:
            raise ValueError(f"参考音频最多{limit}段（包括 AUDIO 批次）。")
        if not 2 <= waveform.shape[2] / rate <= max_duration:
            raise ValueError(f"参考音频{i} 每段时长须为2–{max_duration}秒，不会自动裁剪。")
        if waveform.shape[1] * waveform.shape[2] * 2 + 44 > 15 * 1024 * 1024:
            raise ValueError(f"参考音频{i} 转换后的 WAV 不得超过15 MiB。")
        if not torch.isfinite(waveform).all():
            raise ValueError(f"参考音频{i} 包含无效采样值。")
        for frame in waveform.detach().cpu():
            pcm = (frame.clamp(-1, 1).transpose(0, 1).numpy() * 32767).round().astype("<i2")
            buffer = io.BytesIO()
            with wave.open(buffer, "wb") as output:
                output.setnchannels(frame.shape[0])
                output.setsampwidth(2)
                output.setframerate(rate)
                output.writeframes(pcm.tobytes())
            files.append(buffer.getvalue())
    return files


def collect_videos(inputs, limit=3):
    from comfy_api.latest import Input

    files = []
    for i in range(1, limit + 1):
        video = inputs.get(f"参考视频{i}")
        if video is None:
            continue
        if not isinstance(video, Input.Video):
            raise ValueError(f"参考视频{i} 须为 ComfyUI VIDEO，请连接原生“加载视频”的 VIDEO 输出。")
        duration = video.get_duration()
        if not math.isfinite(duration) or not 0 < duration <= 15:
            raise ValueError(f"参考视频{i} 时长须大于0且不超过15秒。")
        buffer = io.BytesIO()
        video.save_to(buffer, format="mp4", codec="h264")
        raw = buffer.getvalue()
        if not raw or len(raw) > 50 * 1024 * 1024:
            raise ValueError(f"参考视频{i} 转换后的 MP4 须大于 0 且不超过 50 MiB。")
        files.append(raw)
    return files


def resolve_prompt_references(prompt, inputs, image_count, video_count=0, audio_count=0):
    if "@已断开(" in prompt:
        raise ValueError("提示词中有已断开的素材引用，请删除该标记并输入 @ 重新选择。")
    mappings = {}
    for kind, prefix, total in (("图", "参考图", image_count), ("视频", "参考视频", video_count),
                                 ("音频", "参考音频", audio_count)):
        mapping, offset = {}, 0
        for index in range(1, 31):
            if not total:
                break
            value = inputs.get(f"{prefix}{index}", inputs.get(f"图片{index}") if kind == "图" else None)
            if value is None:
                continue
            count = value.shape[0] if kind == "图" else value["waveform"].shape[0] if kind == "音频" else 1
            if offset + count <= total:
                mapping[index] = (offset + 1, offset + count)
            offset += count
        # Legacy URL inputs have one asset per line, without local sockets.
        mappings[kind] = mapping if mapping else {i: (i, i) for i in range(1, total + 1)}

    def replace(match):
        kind, index = match.group(1), int(match.group(2))
        key = "图" if kind == "图片" else kind
        span = mappings[key].get(index)
        if span is None or span[1] < span[0]:
            raise ValueError(f"提示词引用了 @{kind}{index}，但没有对应的有效素材，请输入 @ 重新选择。")
        first, last = span
        number = str(first) if first == last else f"{first}至{last}"
        unit = "张参考图片" if key == "图" else "段参考" + key
        # The API has no mention-ID field. Use explicit per-type upload ordinals in the model's text.
        return f"（第{number}{unit}）"

    return re.sub(r"@(图片|图|视频|音频)(\d+)", replace, prompt)


class ZiyuanQiaomoNode(ZiyuanVideoNode):
    MODEL = "doubao-seedance-2.0"
    REFERENCE_LIMIT = 9
    VIDEO_LIMIT = 3
    AUDIO_LIMIT = 3
    AUDIO_MAX_DURATION = 15
    RESOLUTIONS = ["720p", "480p", "1080p", "4k"]

    @classmethod
    def INPUT_TYPES(cls):
        inputs = super().INPUT_TYPES()
        inputs["required"]["模型"] = ([cls.MODEL],)
        inputs["required"]["比例"] = (["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"] +
                                     (["自动"] if cls.MODEL == SEEDANCE_MINI_MODEL else []), {"default": "16:9"})
        inputs["required"]["分辨率"] = (cls.RESOLUTIONS, {"default": "720p"})
        inputs["required"]["时长秒数"] = ("INT", {"default": 4, "min": 4, "max": 30 if cls.MODEL == "doubao-seedance-2.5" else 15})
        inputs["required"]["生成声音"] = ("BOOLEAN", {"default": True})
        # Keep widget names/order so saved Mini workflows retain their values.
        inputs["optional"] = {
            **reference_inputs(cls.REFERENCE_LIMIT),
            **{f"参考音频{i}": ("AUDIO", {"tooltip": f"每段2–{cls.AUDIO_MAX_DURATION}秒，转为 WAV 后最多15 MiB。"})
               for i in range(1, cls.AUDIO_LIMIT + 1)},
            **{f"参考视频{i}": ("VIDEO", {"tooltip": "MP4 最大 50 MiB，视频不超过 15 秒；由中转站上传。"})
               for i in range(1, cls.VIDEO_LIMIT + 1)},
            "Mini素材模式": (["组合参考", "首尾帧"], {"default": "组合参考",
                              "tooltip": "首尾帧模式：参考图1为首帧，参考图2为可选尾帧，不混用音视频。"}),
            **{name: ("STRING", {"default": "", "multiline": True,
                                "tooltip": "兼容旧工作流链接；2.0/2.5 必须使用巧模签名素材链接。新工作流直接连接参考素材。"})
               for name in ("Mini图片链接", "Mini视频链接")},
            "Mini音频链接": ("STRING", {"default": "", "multiline": True,
                             "tooltip": "兼容旧工作流音频链接；2.0/2.5须使用签名链接。新工作流直接连接 AUDIO。"}),
        }
        return inputs

    def run(self, 提示词, 模型, 比例, 分辨率, 时长秒数, 轮询间隔秒, 种子, 最大等待秒数, API密钥, API地址, 绕过代理, 生成声音=True, **kwargs):
        if not isinstance(生成声音, bool):
            raise ValueError("生成声音须为开关值。")
        return self.generate(提示词, API密钥, API地址, 最大等待秒数, 种子, 模型, "", 时长秒数,
                             _aspect_ratio="adaptive" if 比例 == "自动" else 比例, _resolution=分辨率, _enable_sound=生成声音,
                             _bypass_proxy=绕过代理, _poll_interval=轮询间隔秒, **kwargs)

    def build_payload(self, prompt, model, size, seconds, refs, **kwargs):
        urls = {}
        for name in ("Mini图片链接", "Mini视频链接", "Mini音频链接"):
            text = kwargs.get(name, "")
            if not isinstance(text, str):
                raise ValueError(f"{name} 须为每行一个素材地址的文本。")
            urls[name] = [line.strip() for line in text.splitlines() if line.strip()]
            for url in urls[name]:
                parsed = urlsplit(url)
                mini_asset = model == SEEDANCE_MINI_MODEL and parsed.scheme == "asset" and parsed.netloc
                if (not mini_asset and (parsed.scheme != "https" or not parsed.hostname or not parsed.path)
                        or parsed.username or parsed.fragment or any(c.isspace() for c in url) or "\\" in url):
                    raise ValueError(f"{name} 须使用有效 HTTPS 素材链接；Mini 也接受 asset://。")
                if model != SEEDANCE_MINI_MODEL:
                    query = parse_qs(parsed.query)
                    if not parsed.path.startswith("/api/reference/") or not query.get("expires") or not query.get("signature"):
                        raise ValueError("2.0/2.5 需要巧模签名素材链接；请直接连接本地图片/视频，由中转站上传。")
        images, videos, audio = (urls[name] for name in ("Mini图片链接", "Mini视频链接", "Mini音频链接"))
        local_video_count = sum(kwargs.get(f"参考视频{i}") is not None for i in range(1, self.VIDEO_LIMIT + 1))
        audio_files = collect_audio(kwargs, self.AUDIO_LIMIT, self.AUDIO_MAX_DURATION)
        audio_count = len(audio_files) + len(audio)
        if refs and images or local_video_count and videos or audio_files and audio:
            raise ValueError("同类素材不能同时使用本地连线和旧链接，请清空旧链接或断开对应连线。")
        image_count, video_count = len(refs) + len(images), local_video_count + len(videos)
        if image_count > self.REFERENCE_LIMIT or video_count > self.VIDEO_LIMIT or audio_count > self.AUDIO_LIMIT:
            raise ValueError(f"{model} 最多{self.REFERENCE_LIMIT}张参考图、{self.VIDEO_LIMIT}段参考视频、{self.AUDIO_LIMIT}段参考音频。")
        if image_count + video_count + audio_count > 12:
            raise ValueError("图片、视频、音频合计最多12个参考素材（包括 IMAGE/AUDIO 批次）。")
        prompt = resolve_prompt_references(prompt, kwargs, image_count, video_count, audio_count)
        mode = kwargs.get("Mini素材模式", "组合参考")
        if mode not in ("组合参考", "首尾帧"):
            raise ValueError("请选择有效的素材模式。")
        if mode == "首尾帧" and (not 1 <= image_count <= 2 or audio_count or video_count):
            raise ValueError("首尾帧模式须提供1–2张图片（先首帧、后尾帧），不能混用参考音频或视频。")
        if audio_count and not image_count and not video_count and model != "doubao-seedance-2.5":
            raise ValueError(f"{model} 的参考音频须搭配参考图片或参考视频。")
        content = []
        for kind, items in (("image", images), ("video", videos), ("audio", audio)):
            for index, url in enumerate(items):
                role = ("first_frame", "last_frame")[index] if mode == "首尾帧" else f"reference_{kind}"
                content.append({"type": f"{kind}_url", f"{kind}_url": {"url": url}, "role": role})
        metadata = {"resolution": kwargs["_resolution"], "ratio": kwargs["_aspect_ratio"],
                    "generate_audio": kwargs.get("_enable_sound", True)}
        if content:
            metadata["content"] = content
        payload = {"model": model, "prompt": prompt, "seconds": str(seconds), "metadata": metadata}
        if refs:
            payload["images"] = refs
            payload["_frame_mode"] = mode == "首尾帧"
        if local_video_count:
            payload["_video_files"] = collect_videos(kwargs, self.VIDEO_LIMIT)
        if audio_files:
            payload["_audio_files"] = audio_files
        return payload


class ZiyuanSeedanceMiniNode(ZiyuanQiaomoNode):
    MODEL = SEEDANCE_MINI_MODEL
    RESOLUTIONS = ["720p"]
    AUDIO_MAX_DURATION = 30


class ZiyuanQiaomo25Node(ZiyuanQiaomoNode):
    MODEL = "doubao-seedance-2.5"
    RESOLUTIONS = ["720p", "480p", "1080p"]
    REFERENCE_LIMIT = 12
    VIDEO_LIMIT = 12
    AUDIO_LIMIT = 10
    AUDIO_MAX_DURATION = 30


VIDEO_NODES = {VIDEO_MODEL: ZiyuanVideoNode, "doubao-seedance-2.0": ZiyuanQiaomoNode,
               SEEDANCE_MINI_MODEL: ZiyuanSeedanceMiniNode, "doubao-seedance-2.5": ZiyuanQiaomo25Node}


class ZiyuanUnifiedVideoNode(ZiyuanVideoNode):
    CATEGORY = "ziyuanAI"

    @classmethod
    def INPUT_TYPES(cls):
        inputs = ZiyuanVideoNode.INPUT_TYPES()
        profiles = {}
        for model, node in VIDEO_NODES.items():
            required = node.INPUT_TYPES()["required"]
            duration = required["时长秒数"]
            profiles[model] = {"ratios": required["比例"][0], "resolutions": required["分辨率"][0],
                               "seconds": duration[0] if isinstance(duration[0], list) else None,
                               "duration": duration[1], "images": node.REFERENCE_LIMIT,
                               "audio": node.AUDIO_LIMIT > 0, "audio_limit": node.AUDIO_LIMIT,
                               "videos": node.VIDEO_LIMIT, "sound": "生成声音" in required,
                               "qiaomo": model in QIAOMO_MODELS}
        inputs["required"]["模型"] = (list(VIDEO_NODES), {"ziyuan_profiles": profiles})
        inputs["required"]["分辨率"] = (["720p", "1080p", "480p", "4k"], {"default": "720p"})
        inputs["required"]["时长秒数"] = (list(range(1, 61)), {"default": 5})
        inputs["required"]["生成声音"] = ("BOOLEAN", {"default": True})
        # Retain legacy sockets in the schema so old incompatible links fail explicitly.
        # The frontend only exposes each current model's supported sockets.
        inputs["optional"] = {**ZiyuanQiaomo25Node.INPUT_TYPES()["optional"], **reference_inputs(30),
                              **{f"参考音频{i}": ("AUDIO",) for i in range(1, 11)}}
        return inputs

    def run(self, 提示词, 模型, 比例, 分辨率, 时长秒数, 轮询间隔秒, 种子, 最大等待秒数, API密钥, API地址, 绕过代理, 生成声音=True, **kwargs):
        node_type = VIDEO_NODES.get(模型)
        if node_type is None:
            raise ValueError("请选择支持的视频模型。")
        required = node_type.INPUT_TYPES()["required"]
        if 比例 not in required["比例"][0] or 分辨率 not in required["分辨率"][0]:
            raise ValueError(f"{模型} 不支持所选比例或分辨率，请重新选择。")
        duration = required["时长秒数"]
        if type(时长秒数) is not int:
            raise ValueError("视频时长须为整数秒。")
        valid_duration = (时长秒数 in duration[0] if isinstance(duration[0], list)
                          else duration[1]["min"] <= 时长秒数 <= duration[1]["max"])
        if not valid_duration:
            raise ValueError(f"{模型} 不支持所选时长，请重新选择。")
        for i in range(node_type.REFERENCE_LIMIT + 1, 31):
            if kwargs.get(f"参考图{i}") is not None:
                raise ValueError(f"{模型} 最多支持 {node_type.REFERENCE_LIMIT} 张参考图，请断开参考图{i}。")
        for prefix, limit in (("参考音频", node_type.AUDIO_LIMIT), ("参考视频", node_type.VIDEO_LIMIT)):
            for i in range(limit + 1, 13):
                if kwargs.get(f"{prefix}{i}") is not None:
                    raise ValueError(f"{模型} 最多支持 {limit} 段{prefix}，请断开{prefix}{i}。")
        if 模型 in QIAOMO_MODELS:
            kwargs["生成声音"] = 生成声音
        return node_type().run(提示词, 模型, 比例, 分辨率, 时长秒数, 轮询间隔秒,
                               种子, 最大等待秒数, API密钥, API地址, 绕过代理, **kwargs)


def submit_job(node, inputs):
    validation = validate_api_inputs(inputs.get("API密钥", ""), inputs.get("最大等待秒数"))
    if validation is not True:
        raise ValueError(validation)
    api_key = jobs.resolve_api_key(inputs.get("API密钥", ""))
    inputs["API密钥"] = api_key
    return node.run(**inputs, _async=True)


class ZiyuanImageSubmitNode(ZiyuanImageNode):
    FUNCTION = "submit"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("任务信息",)
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        # Match the reference node's image controls, plus the Ziyuan model selector.
        return {
            "required": {
                "提示词": ("STRING", {"multiline": True, "default": ""}),
                "模型预设": (list(IMAGE_MODELS), {
                    "default": IMAGE_MODELS[0],
                    "ziyuan_banana_models": list(BANANA_MODELS),
                    "ziyuan_banana_ratios": list(BANANA_RATIOS),
                }),
                "API密钥": ("STRING", {"multiline": False, "default": "",
                                       "tooltip": "可留空使用 ZIYUAN_API_KEY 环境变量；填入的密钥会随工作流保存。"}),
                "图像尺寸": (["1K", "2K", "4K"], {"default": "2K"}),
                "图像比例": (RATIOS, {"default": "自动",
                                      "tooltip": "自动沿用第一张参考图比例；T香蕉取最接近的支持比例；无参考图时为 1:1。"}),
                "质量": (["自动", "高", "中等", "低"], {"default": "自动"}),
                "输出格式": (["自动", "png", "jpeg", "webp"], {"default": "自动"}),
                "种子": ("INT", {"default": 0, "min": 0, "max": 2147483647, "control_after_generate": True,
                                 "tooltip": "随请求发送给接口。固定种子可用于对照，复现效果取决于模型。"}),
                "最大等待秒数": ("INT", {"default": 1200, "min": 30, "max": 7200}),
                "API地址": ("STRING", {"default": "https://ziyuanai.cn"}),
                "绕过代理": ("BOOLEAN", {"default": True}),
            },
            "optional": reference_inputs(),
        }

    def submit(self, **kwargs):
        inputs = dict(kwargs)
        inputs.pop("自定义模型", None)
        model = inputs.get("模型预设", inputs.get("模型"))
        inputs.update({
            "提示词": inputs.get("提示词", inputs.get("prompt", "")),
            "模型": model,
            "比例": inputs.get("图像比例", inputs.get("比例", "自动")),
            "分辨率": inputs.get("图像尺寸", inputs.get("分辨率", "2K")),
            "质量": inputs.get("质量", "自动"),
            "输出格式": inputs.get("输出格式", "自动"),
            "生成数量": 1,
            "最大等待秒数": inputs.get("最大等待秒数", 1200),
            "API地址": inputs.get("API地址", "https://ziyuanai.cn"),
            "绕过代理": inputs.get("绕过代理", True),
        })
        return submit_job(ZiyuanImageNode(), inputs)


class ZiyuanUnifiedVideoSubmitNode(ZiyuanUnifiedVideoNode):
    FUNCTION = "submit"
    RETURN_TYPES = ("STRING",)
    RETURN_NAMES = ("任务信息",)

    def submit(self, **kwargs):
        return submit_job(ZiyuanUnifiedVideoNode(), kwargs)


class ZiyuanImageFetchNode:
    CATEGORY = "ziyuanAI"
    FUNCTION = "fetch"
    RETURN_TYPES = ZiyuanImageNode.RETURN_TYPES
    RETURN_NAMES = ZiyuanImageNode.RETURN_NAMES
    OUTPUT_IS_LIST = (True, True)
    OUTPUT_NODE = True

    @classmethod
    def INPUT_TYPES(cls):
        return {
            "required": {
                "API密钥": ("STRING", {"default": "",
                                       "tooltip": "填写提交任务时使用的同一密钥；留空使用 ZIYUAN_API_KEY。"}),
                "最多等待秒数": ("INT", {"default": 300, "min": 1, "max": 7200,
                                        "tooltip": "等待本批任务完成的总秒数；到时返回已完成结果，未完成项留到下次获取。"}),
                "绕过代理": ("BOOLEAN", {"default": True}),
            }
        }

    @classmethod
    def IS_CHANGED(cls, **kwargs):
        return float("nan")

    def fetch(self, API密钥=None, 最多等待秒数=300, 绕过代理=True, **kwargs):
        if type(最多等待秒数) is not int or 最多等待秒数 <= 0:
            最多等待秒数 = 300
        api_key = jobs.resolve_api_key(API密钥)
        return self.collect("image", 最多等待秒数, api_key)

    def collect(self, kind, max_wait, api_key):
        results = jobs.fetch_queue(kind, check_cancel, max_wait, api_key)
        outputs = tuple(list(values) for values in zip(*results))
        if results.report:
            print(f"[ziyuanAI] {results.report}")
            outputs[-1][:] = [f"{status}\n{results.report}" for status in outputs[-1]]
        return outputs


class ZiyuanUnifiedVideoFetchNode(ZiyuanImageFetchNode):
    RETURN_TYPES = ZiyuanVideoNode.RETURN_TYPES
    RETURN_NAMES = ZiyuanVideoNode.RETURN_NAMES
    OUTPUT_IS_LIST = (True, True, True)

    def fetch(self, API密钥=None, 最多等待秒数=300, 绕过代理=True, **kwargs):
        if type(最多等待秒数) is not int or 最多等待秒数 <= 0:
            最多等待秒数 = 300
        api_key = jobs.resolve_api_key(API密钥)
        return self.collect("video", 最多等待秒数, api_key)


NODE_CLASS_MAPPINGS = {
    "ZiyuanUnifiedVideoNode": ZiyuanUnifiedVideoNode,
    "ZiyuanUnifiedVideoSubmitNode": ZiyuanUnifiedVideoSubmitNode,
    "ZiyuanUnifiedVideoFetchNode": ZiyuanUnifiedVideoFetchNode,
    "ZiyuanImageNode": ZiyuanImageNode,
    "ZiyuanImageSubmitNode": ZiyuanImageSubmitNode,
    "ZiyuanImageFetchNode": ZiyuanImageFetchNode,
}

NODE_DISPLAY_NAME_MAPPINGS = {
    "ZiyuanUnifiedVideoNode": "ziyuanAI. 视频生成",
    "ZiyuanUnifiedVideoSubmitNode": "ziyuanAI. 视频异步提交",
    "ZiyuanUnifiedVideoFetchNode": "ziyuanAI. 视频异步获取",
    "ZiyuanImageNode": "ziyuanAI. 图片生成",
    "ZiyuanImageSubmitNode": "ziyuanAI. 图片异步提交",
    "ZiyuanImageFetchNode": "ziyuanAI. 图片异步获取",
}
