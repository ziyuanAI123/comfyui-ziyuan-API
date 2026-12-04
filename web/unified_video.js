import { app } from "../../scripts/app.js";
import { ComfyWidgets } from "../../scripts/widgets.js";

const FETCH_NODE_TYPES = new Set(["ZiyuanImageFetchNode", "ZiyuanUnifiedVideoFetchNode"]);

function restoreImageSubmitWidgets(node, info, required) {
    const widget = (name) => node.widgets.find(item => item.name === name);
    const values = info?.widgets_values;
    let restored = info?.widgets_values_named;
    if (!restored && Array.isArray(values)) {
        // Older submit nodes saved seed/control/proxy before the new controls.
        if (values.length === 9 || values.length === 10) {
            const names = ["提示词", "模型预设", "自定义模型", "API密钥", "图像尺寸", "图像比例",
                ...(values.length === 10 ? ["质量"] : []), "种子", "control_after_generate", "绕过代理"];
            restored = Object.fromEntries(names.map((name, index) => [name, values[index]]));
            for (const name of ["质量", "输出格式", "最大等待秒数", "API地址"]) {
                if (!(name in restored)) restored[name] = required[name][1].default;
            }
        } else if (values.length === 13 && ["1K", "2K", "4K"].includes(values[4])) {
            const names = ["提示词", "模型预设", "自定义模型", "API密钥", "图像尺寸", "图像比例",
                "质量", "输出格式", "种子", "control_after_generate", "最大等待秒数", "API地址", "绕过代理"];
            restored = Object.fromEntries(names.map((name, index) => [name, values[index]]));
        } else if (values.length === 14) {
            // Skip the removed custom model/count without shifting later controls.
            const names = ["提示词", "模型预设", "自定义模型", "API密钥", "图像尺寸", "图像比例",
                "质量", "输出格式", "生成数量", "种子", "control_after_generate", "最大等待秒数", "API地址", "绕过代理"];
            restored = Object.fromEntries(names.map((name, index) => [name, values[index]]));
        } else if (values.length === 13 && ["1K", "2K", "4K"].includes(values[3])) {
            // The original submit node inherited the synchronous node's schema.
            const names = ["提示词", "模型预设", "图像比例", "图像尺寸", "质量", "输出格式",
                "生成数量", "种子", "control_after_generate", "最大等待秒数", "API密钥", "API地址", "绕过代理"];
            restored = Object.fromEntries(names.map((name, index) => [name, values[index]]));
        }
    }
    if (restored) {
        const aliases = { "模型": "模型预设", "比例": "图像比例", "分辨率": "图像尺寸" };
        for (const [name, value] of Object.entries(restored)) {
            const item = widget(aliases[name] ?? name);
            if (item) item.value = value;
        }
    }

    // A workflow saved after the bad restore can contain the seed in a combo
    // and NaN (serialized as null) in the count. Recover the surviving seed.
    for (const name of ["质量", "输出格式"]) {
        const item = widget(name);
        if (typeof item?.value === "number" && Number.isInteger(item.value)) {
            widget("种子").value = item.value;
        }
        if (item && !required[name][0].includes(item.value)) item.value = required[name][1].default;
    }
}

function ensureFetchNodeWidgets(node) {
    if (!FETCH_NODE_TYPES.has(node?.type)) return;
    let changed = false;
    for (let i = (node.inputs?.length ?? 0) - 1; i >= 0; i--) {
        if (node.inputs[i].name !== "任务编号") continue;
        node.removeInput(i);
        changed = true;
    }
    const addMissingWidget = (name, create) => {
        if (node.widgets?.some((item) => item.name === name)) return;
        create();
        changed = true;
    };
    addMissingWidget("API密钥", () => ComfyWidgets.STRING(node, "API密钥", [
        "STRING", { default: "", tooltip: "填写提交任务时使用的同一密钥；留空使用 ZIYUAN_API_KEY。" },
    ], app));
    addMissingWidget("最多等待秒数", () => ComfyWidgets.INT(node, "最多等待秒数", [
        "INT", { default: 300, min: 1, max: 7200,
            tooltip: "等待本批任务完成的总秒数；到时返回已完成结果，未完成项留到下次获取。" },
    ], app));
    addMissingWidget("绕过代理", () => ComfyWidgets.BOOLEAN(node, "绕过代理", [
        "BOOLEAN", { default: true },
    ], app));
    const wait = node.widgets?.find((item) => item.name === "最多等待秒数");
    if (wait) {
        const value = Number(wait.value);
        if (!Number.isFinite(value) || value <= 0) {
            wait.value = 300;
            changed = true;
        }
    }
    const order = ["API密钥", "最多等待秒数", "绕过代理"];
    if (node.widgets && order.some((name, index) => node.widgets[index]?.name !== name)) {
        const described = order.map((name) => node.widgets.find((item) => item.name === name)).filter(Boolean);
        node.widgets = [...described, ...node.widgets.filter((item) => !order.includes(item.name))];
        changed = true;
    }
    if (changed) {
        node.setSize([node.size[0], node.computeSize()[1]]);
        node.setDirtyCanvas(true, true);
    }
}

const referencePattern = /@(图片|图|视频|音频)(\d+)/g;
const promptWidget = (node) => node.widgets?.find((widget) => widget.name === "提示词");

function referenceItems(node) {
    return (node.inputs || []).filter((input) => input.link != null && /^参考(图|视频|音频)\d+$/.test(input.name))
        .map((input) => {
            const link = node.graph?.getLink?.(input.link) ?? node.graph?.links?.[input.link];
            const source = node.graph?.getNodeById?.(link?.origin_id);
            const media = source?.widgets?.find((widget) => ["image", "video", "audio"].includes(widget.name))?.value;
            return { token: "@" + input.name.slice(2), link: input.link,
                label: [source?.title, typeof media === "string" ? media : ""].filter(Boolean).join(" · "),
                disabled: input.label?.includes("请断开") };
        });
}

function setPrompt(node, value) {
    const widget = promptWidget(node);
    if (!widget) return;
    widget.value = value;
    const element = node.ziyuanPromptTextarea ?? widget.inputEl ?? widget.element;
    const textarea = element?.matches?.("textarea") ? element : element?.querySelector?.("textarea");
    if (textarea && textarea.value !== value) {
        textarea.value = value;
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    widget.callback?.(value);
    node.setDirtyCanvas(true, true);
}

function remapReferences(node, previous) {
    const items = referenceItems(node);
    const current = Object.fromEntries(items.map((item) => [item.token, item.link]));
    const widget = promptWidget(node);
    if (widget && previous) {
        const value = String(widget.value ?? "").replace(referencePattern, (token, kind, index) => {
            const canonical = "@" + (kind === "图片" ? "图" : kind) + Number(index);
            if (!(canonical in previous)) return token;
            return items.find((item) => item.link === previous[canonical])?.token ?? `@已断开(${kind}${index})`;
        });
        if (value !== widget.value) setPrompt(node, value);
    }
    node.ziyuanReferenceLinks = current;
}

function mentionQuery(text, cursor) {
    const match = /@([^\s@（）(),，。]*)$/.exec(text.slice(0, cursor));
    return match ? { start: cursor - match[0].length, query: match[1] } : null;
}

function insertMention(node, textarea, token) {
    const cursor = textarea.selectionStart;
    const match = mentionQuery(textarea.value, cursor);
    if (!match) return;
    const value = textarea.value.slice(0, match.start) + token + " " + textarea.value.slice(cursor);
    textarea.value = value;
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
    setPrompt(node, value);
    textarea.focus();
    textarea.setSelectionRange(match.start + token.length + 1, match.start + token.length + 1);
}

const promptBindings = new WeakMap();
function bindPrompt(node, textarea) {
    if (!textarea?.matches?.("textarea") || promptBindings.has(textarea)) return;
    let popup, choices = [], selected = 0;
    const close = () => { popup?.remove(); popup = null; };
    const scroll = (event) => { if (!popup?.contains(event.target)) close(); };
    function render(reset = true) {
        if (reset) selected = 0;
        const match = mentionQuery(textarea.value, textarea.selectionStart);
        close();
        if (!match || document.activeElement !== textarea) return;
        choices = referenceItems(node).filter((item) => !item.disabled &&
            (item.token.slice(1) + " " + item.label).toLowerCase().includes(match.query.replace(/^图片/, "图").toLowerCase()));
        selected = Math.min(selected, Math.max(choices.length - 1, 0));
        popup = document.createElement("div");
        popup.className = "ziyuan-reference-picker";
        popup.setAttribute("role", "listbox");
        popup.setAttribute("aria-label", "选择已连接的素材");
        const rect = textarea.getBoundingClientRect();
        const width = Math.min(Math.max(rect.width, 260), 520, window.innerWidth - 16);
        const below = window.innerHeight - rect.bottom;
        const height = Math.min(240, Math.max(below, rect.top) - 12);
        Object.assign(popup.style, { position: "fixed", zIndex: "100000", background: "#222", color: "#eee",
            border: "1px solid #666", borderRadius: "6px", padding: "4px", boxSizing: "border-box",
            font: "13px sans-serif", width: `${width}px`, maxHeight: `${Math.max(60, height)}px`, overflowY: "auto",
            left: `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`,
            ...(below >= 120 ? { top: `${rect.bottom + 4}px` } : { bottom: `${window.innerHeight - rect.top + 4}px` }) });
        if (!choices.length) {
            popup.textContent = referenceItems(node).some((item) => !item.disabled) ? "没有匹配的已连接素材" : "请先连接图片、视频或音频素材";
        }
        choices.forEach((item, index) => {
            const row = document.createElement("div");
            row.setAttribute("role", "option");
            row.setAttribute("aria-selected", String(index === selected));
            row.textContent = `${item.token}  ${item.label || "已连接素材"}`;
            Object.assign(row.style, { padding: "7px 8px", cursor: "pointer", overflowWrap: "anywhere",
                background: index === selected ? "#43556d" : "transparent", borderRadius: "3px" });
            row.addEventListener("pointerdown", (event) => {
                event.preventDefault(); event.stopPropagation();
                insertMention(node, textarea, item.token); close();
            });
            popup.append(row);
        });
        document.body.append(popup);
        popup.children[selected]?.scrollIntoView?.({ block: "nearest" });
    }
    const input = (event) => { if (!event.isComposing) render(); };
    const keydown = (event) => {
        if (!popup || event.isComposing) return;
        if (["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(event.key)) {
            if (!choices.length && event.key !== "Escape") return;
            event.preventDefault(); event.stopImmediatePropagation();
            if (event.key === "Escape") close();
            else if (event.key === "Enter" || event.key === "Tab") { insertMention(node, textarea, choices[selected].token); close(); }
            else { selected = (selected + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length; render(false); }
        }
    };
    textarea.addEventListener("input", input);
    textarea.addEventListener("click", input);
    textarea.addEventListener("compositionend", input);
    textarea.addEventListener("keydown", keydown, true);
    textarea.addEventListener("blur", close);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", scroll, true);
    const cleanup = () => {
        close();
        textarea.removeEventListener("input", input);
        textarea.removeEventListener("click", input);
        textarea.removeEventListener("compositionend", input);
        textarea.removeEventListener("keydown", keydown, true);
        textarea.removeEventListener("blur", close);
        window.removeEventListener("resize", close);
        window.removeEventListener("scroll", scroll, true);
        if (node.ziyuanPromptTextarea === textarea) delete node.ziyuanPromptTextarea;
        promptBindings.delete(textarea);
    };
    node.ziyuanPromptCleanup?.();
    node.ziyuanPromptTextarea = textarea;
    node.ziyuanPromptCleanup = cleanup;
    promptBindings.set(textarea, { refresh: () => { if (popup) render(); } });
}

function attachPrompt(node) {
    const widget = promptWidget(node);
    const element = widget?.inputEl ?? widget?.element;
    const textarea = element?.matches?.("textarea") ? element : element?.querySelector?.("textarea");
    bindPrompt(node, textarea);
}

function compactReferences(node, prefix, type, limit) {
    const pattern = new RegExp(`^${prefix}\\d+$`);
    const slots = node.inputs.filter((input) => pattern.test(input.name));
    const connected = slots.filter((input) => input.link != null);
    const spare = connected.length < limit ? slots.find((input) => input.link == null) : null;
    for (let i = node.inputs.length - 1; i >= 0; i--) {
        const input = node.inputs[i];
        if (pattern.test(input.name) && input.link == null && input !== spare) node.removeInput(i);
    }
    connected.forEach((input, index) => {
        input.name = `${prefix}${index + 1}`;
        input.label = index < limit ? input.name : `${input.name}（请断开，当前模型不支持）`;
    });
    if (connected.length < limit) {
        const name = `${prefix}${connected.length + 1}`;
        if (spare) {
            spare.name = name;
            spare.label = name;
        } else node.addInput(name, type);
    }
}

function updateReferences(node, images, audio, videos = 0) {
    const previous = node.ziyuanReferenceLinks ?? Object.fromEntries(referenceItems(node).map((item) => [item.token, item.link]));
    compactReferences(node, "参考图", "IMAGE", images);
    compactReferences(node, "参考音频", "AUDIO", audio);
    compactReferences(node, "参考视频", "VIDEO", videos);
    // Keep each family's connected slots in order, followed by its single spare.
    const rank = (input) => /^参考图\d+$/.test(input.name) ? 0 : /^参考音频\d+$/.test(input.name) ? 1 : /^参考视频\d+$/.test(input.name) ? 2 : 3;
    // New frontends derive input.link from its index, so capture ownership first.
    const links = new Map(node.inputs.map(input => [input, input.link]));
    const ordered = [...node.inputs].sort((a, b) => rank(a) - rank(b) ||
        (rank(a) < 3 ? Number(links.get(a) == null) - Number(links.get(b) == null) : 0));
    const moves = ordered.flatMap((input, index) => {
        const id = links.get(input);
        const link = id == null ? null : node.graph?.getLink?.(id) ?? node.graph?.links?.[id];
        return link && link.target_slot !== index ? [{ link, index }] : [];
    });
    // Vacate moving endpoints first: the link store rejects occupied targets.
    moves.forEach(({ link }, index) => { link.target_slot = node.inputs.length + index; });
    node.inputs.splice(0, node.inputs.length, ...ordered);
    moves.forEach(({ link, index }) => { link.target_slot = index; });
    remapReferences(node, previous);
    attachPrompt(node);
    promptBindings.get(node.ziyuanPromptTextarea)?.refresh();
}

app.registerExtension({
    name: "ziyuanAI.UnifiedVideo",
    setup() {
        // Vue nodes mount textareas separately from the legacy widget.element.
        document.addEventListener("focusin", (event) => {
            const textarea = event.target;
            if (!textarea.matches?.("textarea")) return;
            const id = textarea.closest("[data-node-id]")?.dataset.nodeId;
            const graph = app.canvas?.graph ?? app.graph;
            const node = graph?.getNodeById?.(id) ?? graph?.getNodeById?.(Number(id));
            if (node?.ziyuanPromptEnabled && Array.from(textarea.labels || []).some((label) => label.textContent.trim() === "提示词")) {
                bindPrompt(node, textarea);
            }
        });
    },
    nodeCreated(node) {
        if (FETCH_NODE_TYPES.has(node?.type)) {
            queueMicrotask(() => ensureFetchNodeWidgets(node));
        }
    },
    loadedGraphNode(node) {
        if (FETCH_NODE_TYPES.has(node?.type)) {
            queueMicrotask(() => ensureFetchNodeWidgets(node));
        }
    },
    beforeRegisterNodeDef(nodeType, nodeData) {
        if (nodeData.name === "ZiyuanVideoToReferenceFrames") {
            const cleanOutputs = (node) => {
                const names = ["video_frames_1", "video_frames_2", "video_frames_3",
                    "video_audio_1", "video_audio_2", "video_audio_3"];
                let changed = false;
                for (let i = (node.outputs?.length ?? 0) - 1; i >= 0; i--) {
                    if (!/^fps_\d+$/.test(node.outputs[i].name)) continue;
                    node.removeOutput(i);
                    changed = true;
                }
                for (const name of names) {
                    if (node.outputs?.some(output => output.name === name)) continue;
                    node.addOutput(name, name.startsWith("video_frames_") ? "IMAGE" : "AUDIO");
                    changed = true;
                }
                if (node.outputs.some((output, index) => output.name !== names[index])) {
                    node.outputs.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
                    changed = true;
                }
                node.outputs.forEach((output, index) => {
                    for (const id of output.links ?? []) {
                        const link = node.graph?.getLink ? node.graph.getLink(id) : node.graph?.links?.[id];
                        if (link) link.origin_slot = index;
                    }
                });
                if (changed) {
                    node.setSize([node.size[0], node.computeSize()[1]]);
                    node.setDirtyCanvas(true, true);
                }
            };
            for (const hook of ["onNodeCreated", "onConfigure"]) {
                const original = nodeType.prototype[hook];
                nodeType.prototype[hook] = function () {
                    const result = original?.apply(this, arguments);
                    queueMicrotask(() => cleanOutputs(this));
                    return result;
                };
            }
            return;
        }
        if (["ZiyuanImageFetchNode", "ZiyuanUnifiedVideoFetchNode"].includes(nodeData.name)) {
            for (const hook of ["onNodeCreated", "onConfigure"]) {
                const original = nodeType.prototype[hook];
                nodeType.prototype[hook] = function () {
                    const result = original?.apply(this, arguments);
                    queueMicrotask(() => ensureFetchNodeWidgets(this));
                    return result;
                };
            }
            return;
        }
        const imageNode = ["ZiyuanImageNode", "ZiyuanImageSubmitNode"].includes(nodeData.name);
        const imageSubmitNode = nodeData.name === "ZiyuanImageSubmitNode";
        if (!imageNode && !["ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"].includes(nodeData.name)) return;
        const imageModelName = nodeData.input.required["模型预设"] ? "模型预设" : "模型";
        const modelSpec = nodeData.input.required[imageNode ? imageModelName : "模型"];
        const profiles = imageNode ? null : modelSpec?.[1]?.ziyuan_profiles;
        const bananaModels = imageNode ? (modelSpec?.[1]?.ziyuan_banana_models ?? []) : [];
        const bananaRatios = imageNode ? (modelSpec?.[1]?.ziyuan_banana_ratios ?? []) : [];
        const imageLimit = Object.keys(nodeData.input.optional).filter((name) => /^参考图\d+$/.test(name)).length;

        function update(node) {
            const widget = (name) => node.widgets.find((item) => item.name === name);
            if (imageNode) {
                const modelWidget = widget(imageModelName) ?? widget("模型");
                const banana = bananaModels.includes(modelWidget?.value);
                for (const name of ["质量", "输出格式"]) {
                    const item = widget(name);
                    if (!item) continue;
                    if (!item.ziyuanOriginal) item.ziyuanOriginal = { type: item.type, computeSize: item.computeSize };
                    item.type = banana ? "ziyuan_hidden" : item.ziyuanOriginal.type;
                    item.computeSize = banana ? () => [0, -4] : item.ziyuanOriginal.computeSize;
                    item.hidden = banana;
                }
                const count = widget("生成数量");
                if (count) {
                    count.options.max = banana ? 1 : 10;
                    if (banana) count.value = 1;
                }
                const ratio = widget("比例") ?? widget("图像比例");
                if (ratio && bananaRatios.length) {
                    ratio.options.values = ["自动", ...bananaRatios, ...(banana ? [] : ["21:9"])];
                    if (!ratio.options.values.includes(ratio.value)) ratio.value = "自动";
                }
                updateReferences(node, imageLimit, 0);
                node.setSize([node.size[0], node.computeSize()[1]]);
                node.setDirtyCanvas(true, true);
                return;
            }
            const profile = profiles[widget("模型").value];
            if (!profile) return;
            for (const [name, values] of [["比例", profile.ratios], ["分辨率", profile.resolutions]]) {
                const item = widget(name);
                item.options.values = [...values];
                if (!values.includes(item.value)) item.value = values.includes("16:9") ? "16:9" : values[0];
            }
            const duration = widget("时长秒数");
            duration.options.values = profile.seconds ? [...profile.seconds] :
                Array.from({ length: profile.duration.max - profile.duration.min + 1 }, (_, i) => i + profile.duration.min);
            if (!duration.options.values.includes(duration.value)) duration.value = profile.duration.default;
            const sound = widget("生成声音");
            if (!sound.ziyuanOriginal) sound.ziyuanOriginal = { type: sound.type, computeSize: sound.computeSize };
            sound.type = profile.sound ? sound.ziyuanOriginal.type : "ziyuan_hidden";
            sound.computeSize = profile.sound ? sound.ziyuanOriginal.computeSize : () => [0, -4];
            sound.hidden = !profile.sound;

            for (const name of ["Mini素材模式", "Mini图片链接", "Mini视频链接", "Mini音频链接"]) {
                const item = widget(name);
                if (!item) continue;
                const visible = profile.qiaomo && (name === "Mini素材模式" || Boolean(item.value?.trim()));
                item.label = name.replace("Mini", "");
                if (!item.ziyuanOriginal) item.ziyuanOriginal = { type: item.type, computeSize: item.computeSize };
                item.type = visible ? item.ziyuanOriginal.type : "ziyuan_hidden";
                item.computeSize = visible ? item.ziyuanOriginal.computeSize : () => [0, -4];
                item.hidden = !visible;
                if (item.inputEl) item.inputEl.style.display = visible ? "" : "none";
            }

            const frames = profile.qiaomo && widget("Mini素材模式")?.value === "首尾帧";
            updateReferences(node, frames ? 2 : profile.images, frames ? 0 : profile.audio_limit, frames ? 0 : profile.videos);
            node.setSize([node.size[0], node.computeSize()[1]]);
            node.setDirtyCanvas(true, true);
        }

        const pending = new WeakSet();
        function schedule(node) {
            if (pending.has(node)) return;
            pending.add(node);
            // Wait until connect/disconnect or graph restoration has finished.
            queueMicrotask(() => {
                try { update(node); }
                finally { pending.delete(node); }
            });
        }

        const created = nodeType.prototype.onNodeCreated;
        nodeType.prototype.onNodeCreated = function () {
            const result = created?.apply(this, arguments);
            this.ziyuanPromptEnabled = true;
            for (const name of [imageNode ? imageModelName : "模型", "Mini素材模式"]) {
                const item = this.widgets.find((item) => item.name === name);
                if (!item) continue;
                const changed = item.callback;
                item.callback = (...args) => {
                    changed?.apply(item, args);
                    schedule(this);
                };
            }
            // Let workflow configuration restore values and input links first.
            schedule(this);
            return result;
        };
        const configured = nodeType.prototype.onConfigure;
        nodeType.prototype.onConfigure = function () {
            const result = configured?.apply(this, arguments);
            if (imageSubmitNode && nodeData.input.required["模型预设"]) {
                restoreImageSubmitWidgets(this, arguments[0], nodeData.input.required);
            }
            delete this.ziyuanReferenceLinks;
            schedule(this);
            return result;
        };
        const connections = nodeType.prototype.onConnectionsChange;
        nodeType.prototype.onConnectionsChange = function () {
            const result = connections?.apply(this, arguments);
            schedule(this);
            return result;
        };
        const draw = nodeType.prototype.onDrawForeground;
        nodeType.prototype.onDrawForeground = function () {
            const result = draw?.apply(this, arguments);
            attachPrompt(this);
            return result;
        };
        const removed = nodeType.prototype.onRemoved;
        nodeType.prototype.onRemoved = function () {
            this.ziyuanPromptCleanup?.();
            return removed?.apply(this, arguments);
        };
    },
});
