import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/unified_video.js", import.meta.url), "utf8")
    .replace('import { app } from "../../scripts/app.js";', "const app = { registerExtension(extension) { this.extension = extension; } };")
    .replace('import { ComfyWidgets } from "../../scripts/widgets.js";', "const ComfyWidgets = {};");
const { app } = await import("data:text/javascript;base64," + Buffer.from(source + "\nexport { app };").toString("base64"));
const required = {
    提示词: ["STRING", { default: "" }],
    模型预设: [["gpt-image-2-super", "T香蕉2"], { default: "gpt-image-2-super", ziyuan_banana_models: ["T香蕉2"] }],
    API密钥: ["STRING", { default: "" }],
    图像尺寸: [["1K", "2K", "4K"], { default: "2K" }],
    图像比例: [["自动", "9:16", "16:9"], { default: "自动" }],
    质量: [["自动", "高", "中等", "低"], { default: "自动" }],
    输出格式: [["自动", "png", "jpeg", "webp"], { default: "自动" }],
    种子: ["INT", { default: 0, min: 0, max: 2147483647, control_after_generate: true }],
    最大等待秒数: ["INT", { default: 1200, min: 30, max: 7200 }],
    API地址: ["STRING", { default: "https://ziyuanai.cn" }],
    绕过代理: ["BOOLEAN", { default: true }],
};
const value = (node, name) => node.widgets.find(w => w.name === name).value;

class Node {
    constructor() {
        this.widgets = Object.entries(required).flatMap(([name, [type, options]]) => {
            let current = options.default;
            const widget = { name, type: Array.isArray(type) ? "combo" : "text", options: { ...options, values: type } };
            Object.defineProperty(widget, "value", {
                get: () => current,
                set: v => { current = type === "INT" && v != null ? Number(v) : v; },
            });
            return options.control_after_generate ? [widget, {
                name: "control_after_generate", type: "combo", value: "randomize", options: {},
            }] : [widget];
        });
        this.inputs = [{ name: "参考图1", type: "IMAGE", link: 101 },
            { name: "提示词", type: "STRING", link: 102, widget: { name: "提示词" } }];
        this.graph = { links: { 101: { target_slot: 0 }, 102: { target_slot: 1 } } };
        this.properties = {};
        this.size = [420, 720];
    }
    onConfigure() { return "configured"; }
    addInput(name, type) { this.inputs.push({ name, type, link: null }); }
    removeInput(index) {
        assert.equal(this.inputs[index].link, null);
        this.inputs.splice(index, 1);
        this.inputs.forEach((input, slot) => {
            if (input.link != null) this.graph.links[input.link].target_slot = slot;
        });
    }
    computeSize() { return [420, 720]; }
    setSize(size) { this.size = size; }
    setDirtyCanvas() {}
    configure(info) {
        // LiteGraph restores positional values before calling onConfigure.
        this.widgets.forEach((widget, index) => {
            if (index < info.widgets_values.length) widget.value = info.widgets_values[index];
        });
        assert.equal(this.onConfigure(info), "configured");
    }
}
app.extension.beforeRegisterNodeDef(Node, { name: "ZiyuanImageSubmitNode", input: {
    required, optional: Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`参考图${i + 1}`, ["IMAGE"]])),
} });

function assertConnections(node) {
    assert.equal(node.widgets.some(w => w.name === "生成数量"), false);
    assert.equal(node.widgets.some(w => w.name === "自定义模型"), false);
    assert.deepEqual(node.inputs.map(input => [input.name, input.link]), [["参考图1", 101], ["参考图2", null], ["提示词", 102]]);
    assert.deepEqual(node.graph.links, { 101: { target_slot: 0 }, 102: { target_slot: 2 } });
}
function assertCommon(node) {
    assert.equal(value(node, "模型预设"), "gpt-image-2-super");
    assert.equal(value(node, "API密钥"), "test-key");
    assert.equal(value(node, "图像尺寸"), "4K");
    assert.equal(value(node, "图像比例"), "9:16");
    assertConnections(node);
}
const prefix = ["人物提示词", "gpt-image-2-super", "custom-image-model", "test-key", "4K", "9:16"];

for (const quality of [false, true]) {
    test(`image submit: migrate old widgets ${quality ? "with" : "without"} quality`, async () => {
        const node = new Node();
        node.configure({ widgets_values: [...prefix, ...(quality ? ["高"] : []), 1362715714, "fixed", false] });
        await Promise.resolve();
        assertCommon(node);
        assert.equal(value(node, "提示词"), "人物提示词");
        assert.equal(value(node, "质量"), quality ? "高" : "自动");
        assert.equal(value(node, "输出格式"), "自动");
        assert.equal(value(node, "种子"), 1362715714);
        assert.equal(value(node, "control_after_generate"), "fixed");
        assert.equal(value(node, "绕过代理"), false);
        assert.equal(value(node, "最大等待秒数"), 1200);
        assert.equal(value(node, "API地址"), "https://ziyuanai.cn");
    });
}

for (const invalid of [NaN, null]) {
    test(`image submit: repair screenshot corruption with count ${String(invalid)}`, async () => {
        const node = new Node();
        node.configure({ widgets_values: [...prefix, "自动", 1362715714, invalid, 0, "randomize", 1200, "https://ziyuanai.cn", true] });
        await Promise.resolve();
        assertCommon(node);
        assert.equal(value(node, "输出格式"), "自动");
        assert.equal(value(node, "种子"), 1362715714);
        const saved = JSON.parse(JSON.stringify({ widgets_values: node.widgets.map(w => w.value) }));
        const restored = new Node();
        restored.configure(saved);
        await Promise.resolve();
        assert.deepEqual(restored.widgets.map(w => w.value), node.widgets.map(w => w.value));
        assertConnections(restored);
    });
}

test("image submit: keep valid current values and converted prompt placeholder", async () => {
    const node = new Node();
    const values = [null, ...prefix.slice(1), "低", "webp", 81234, "decrement", 600, "https://example.test", false];
    node.configure({ widgets_values: values });
    await Promise.resolve();
    assert.deepEqual(node.widgets.map(w => w.value), ["", ...values.slice(1)].filter((_, i) => i !== 2));
    assertConnections(node);
});

test("image submit: restore named values even if serialized widget order differs", async () => {
    const node = new Node();
    const values = [...prefix, "高", "png", 81234, "fixed", 600, "https://example.test", false];
    const names = ["提示词", "模型预设", "自定义模型", "API密钥", "图像尺寸", "图像比例",
        "质量", "输出格式", "种子", "control_after_generate", "最大等待秒数", "API地址", "绕过代理"];
    const named = Object.fromEntries(names.map((name, index) => [name, values[index]]));
    node.configure({ widgets_values: [...values].reverse(), widgets_values_named: named });
    await Promise.resolve();
    assert.deepEqual(node.widgets.map(w => w.value), values.filter((_, i) => i !== 2));
    assertConnections(node);
});

test("image submit: migrate the original inherited schema", async () => {
    const node = new Node();
    node.configure({ widgets_values: ["原始提示词", "gpt-image-2-super", "9:16", "4K", "高", "png",
        3, 81234, "fixed", 600, "test-key", "https://example.test", false] });
    await Promise.resolve();
    assert.equal(value(node, "模型预设"), "gpt-image-2-super");
    assert.equal(node.widgets.some(w => w.name === "自定义模型"), false);
    assert.equal(value(node, "API密钥"), "test-key");
    assert.equal(value(node, "图像尺寸"), "4K");
    assert.equal(value(node, "图像比例"), "9:16");
    assert.equal(value(node, "输出格式"), "png");
    assert.equal(value(node, "种子"), 81234);
    assert.equal(value(node, "最大等待秒数"), 600);
    assert.equal(value(node, "API地址"), "https://example.test");
    assert.equal(value(node, "绕过代理"), false);
    assertConnections(node);
});

test("image submit: migrate original named controls", async () => {
    const node = new Node();
    const names = ["提示词", "模型", "比例", "分辨率", "质量", "输出格式", "生成数量", "种子",
        "control_after_generate", "最大等待秒数", "API密钥", "API地址", "绕过代理"];
    const values = ["原始提示词", "T香蕉2", "9:16", "4K", "高", "png", 1, 81234,
        "fixed", 600, "test-key", "https://example.test", false];
    node.configure({ widgets_values: values, widgets_values_named: Object.fromEntries(names.map((name, i) => [name, values[i]])) });
    await Promise.resolve();
    assert.equal(value(node, "模型预设"), "T香蕉2");
    assert.equal(value(node, "图像尺寸"), "4K");
    assert.equal(value(node, "图像比例"), "9:16");
    assert.equal(value(node, "API密钥"), "test-key");
    assert.equal(value(node, "种子"), 81234);
    assertConnections(node);
});

test("image submit: discard the old count without shifting later controls", async () => {
    const values = [...prefix, "高", "png", 7, 81234, "fixed", 600, "https://example.test", false];
    const names = [...Object.keys(required)];
    names.splice(names.indexOf("API密钥"), 0, "自定义模型");
    names.splice(names.indexOf("种子"), 0, "生成数量");
    names.splice(names.indexOf("最大等待秒数"), 0, "control_after_generate");
    for (const named of [false, true]) {
        const node = new Node();
        node.configure({ widgets_values: values, ...(named ? {
            widgets_values_named: Object.fromEntries(names.map((name, i) => [name, values[i]])),
        } : {}) });
        await Promise.resolve();
        assertCommon(node);
        assert.deepEqual(node.widgets.map(w => w.value), values.filter((_, i) => i !== 2 && i !== 8));
    }
});

test("image submit: model preset changes update hidden controls without adding a count", async () => {
    const node = new Node();
    node.onNodeCreated();
    await Promise.resolve();
    const model = node.widgets.find(w => w.name === "模型预设");
    model.value = "T香蕉2";
    model.callback(model.value);
    await Promise.resolve();
    assert.equal(node.widgets.find(w => w.name === "输出格式").hidden, true);
    model.value = "gpt-image-2-super";
    model.callback(model.value);
    await Promise.resolve();
    assert.equal(node.widgets.find(w => w.name === "输出格式").hidden, false);
    assertConnections(node);
});

test("image submit: current widget layout survives save and reload without a custom model", async () => {
    const node = new Node();
    const values = ["新提示词", "gpt-image-2-super", "test-key", "4K", "9:16", "高",
        "jpeg", 123456, "fixed", 900, "https://example.test", false];
    node.configure({ widgets_values: values });
    await Promise.resolve();
    assert.deepEqual(node.widgets.map(w => w.value), values);
    assertConnections(node);
    const restored = new Node();
    restored.configure(JSON.parse(JSON.stringify({ widgets_values: node.widgets.map(w => w.value) })));
    await Promise.resolve();
    assert.deepEqual(restored.widgets.map(w => w.value), values);
    assertConnections(restored);
});
