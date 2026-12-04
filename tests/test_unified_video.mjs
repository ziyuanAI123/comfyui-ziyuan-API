import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/unified_video.js", import.meta.url), "utf8")
    .replace('import { app } from "../../scripts/app.js";', "const app = { registerExtension(extension) { this.extension = extension; } };")
    .replace('import { ComfyWidgets } from "../../scripts/widgets.js";', `const ComfyWidgets = {
        STRING: (node, name, [, options]) => node.addWidget("text", name, options.default, undefined, options),
        INT: (node, name, [, options]) => node.addWidget("number", name, options.default, undefined, options),
        BOOLEAN: (node, name, [, options]) => node.addWidget("toggle", name, options.default, undefined, options),
    };`);
const { app, referenceItems, mentionQuery } = await import("data:text/javascript;base64," + Buffer.from(source + "\nexport { app, referenceItems, mentionQuery };").toString("base64"));
const profiles = {
    omni: { ratios: ["自动", "16:9", "9:16", "1:1", "4:3"], resolutions: ["720p", "1080p"], duration: { min: 1, max: 60, default: 5 }, images: 14, audio_limit: 0, videos: 0, sound: false },
    full: { ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], resolutions: ["720p", "480p", "1080p", "4k"], duration: { min: 4, max: 15, default: 4 }, images: 9, audio_limit: 3, videos: 3, sound: true, qiaomo: true },
    mini: { ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9", "自动"], resolutions: ["720p"], duration: { min: 4, max: 15, default: 4 }, images: 9, audio_limit: 3, videos: 3, sound: true, qiaomo: true },
    newer: { ratios: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"], resolutions: ["720p", "480p", "1080p"], duration: { min: 4, max: 30, default: 4 }, images: 12, audio_limit: 10, videos: 12, sound: true, qiaomo: true },
};

for (const name of ["ZiyuanImageFetchNode", "ZiyuanUnifiedVideoFetchNode"]) {
    for (const keyAsInput of [false, true]) {
        test(`${name}: remove saved task socket and preserve API key ${keyAsInput ? "connection" : "widget"}`, async () => {
            class Node {
                constructor() {
                    this.type = name;
                    this.inputs = [];
                    this.widgets = [{ name: "API密钥", value: "saved-test-key" }];
                    this.size = [390, 210];
                    this.graph = { links: {} };
                }
            addWidget(type, name, value, callback, options) {
                const widget = { type, name, value, callback, options };
                this.widgets.push(widget);
                return widget;
            }
                onNodeCreated() { this.created = true; return "created"; }
                onConfigure() { this.configured = true; return "configured"; }
                removeInput(index) {
                    delete this.graph.links[this.inputs[index].link];
                    this.inputs.splice(index, 1);
                    this.inputs.forEach((input, slot) => {
                        if (input.link != null) this.graph.links[input.link].target_slot = slot;
                    });
                }
                computeSize() { return [390, 100 + this.inputs.length * 20]; }
                setSize(size) { this.size = size; }
                setDirtyCanvas() { this.dirty = true; }
            }
            app.extension.beforeRegisterNodeDef(Node, { name });
            const node = new Node();
            assert.equal(node.onNodeCreated(), "created");
            await Promise.resolve();
            node.inputs = [{ name: "任务编号", type: "STRING", link: 1 }];
            node.graph.links[1] = { id: 1, target_slot: 0 };
            if (keyAsInput) {
                node.inputs.push({ name: "API密钥", type: "STRING", link: 2 });
                node.graph.links[2] = { id: 2, target_slot: 1 };
            }
            const keyWidget = node.widgets[0];
            assert.equal(node.onConfigure(), "configured");
            await Promise.resolve();
            assert.equal(node.inputs.some(input => input.name === "任务编号"), false);
            assert.equal(node.graph.links[1], undefined);
            assert.equal(node.widgets[0], keyWidget);
            assert.equal(keyWidget.value, "saved-test-key");
            assert.equal(node.size[0], 390);
            assert.equal(node.dirty, true);
            if (keyAsInput) {
                assert.equal(node.inputs[0].name, "API密钥");
                assert.equal(node.inputs[0].link, 2);
                assert.equal(node.graph.links[2].target_slot, 0);
            }
            node.onConfigure();
            await Promise.resolve();
            assert.equal(node.inputs.length, keyAsInput ? 1 : 0);
        });
    }
}

for (const name of ["ZiyuanImageFetchNode", "ZiyuanUnifiedVideoFetchNode"]) {
    test(`${name}: restore every missing control on a loaded legacy node`, async () => {
        const node = {
            type: name,
            size: [390, 110],
            inputs: [],
            widgets: [],
            addWidget(type, widgetName, value, callback, options) {
                const widget = { type, name: widgetName, value, callback, options };
                this.widgets.push(widget);
                return widget;
            },
            computeSize() { return [390, this.widgets.length * 30]; },
            setSize(size) { this.size = size; },
            setDirtyCanvas() { this.dirty = true; },
        };

        app.extension.loadedGraphNode(node);
        await Promise.resolve();

        assert.deepEqual(node.widgets.map((widget) => widget.name), ["API密钥", "最多等待秒数", "绕过代理"]);
        assert.equal(node.widgets[1].value, 300);
        assert.equal(node.dirty, true);
    });
}

for (const oldLayout of ["frames-only", "frames-audio-fps"]) {
test(`video converter: restore audio from ${oldLayout} and preserve existing connections`, async () => {
    class Node {
        constructor() {
            this.inputs = [{ name: "video", link: 100 }];
            this.outputs = [1, 2, 3].flatMap(index => [
                { name: `video_frames_${index}`, type: "IMAGE", links: [index * 3] },
                { name: `video_audio_${index}`, type: "AUDIO", links: [index * 3 + 1] },
                { name: `fps_${index}`, type: "FLOAT", links: [index * 3 + 2] },
            ]);
            if (oldLayout === "frames-only") {
                this.outputs = this.outputs.filter(output => output.type === "IMAGE");
            }
            this.graph = { links: Object.fromEntries(this.outputs.map((output, slot) =>
                [output.links[0], { origin_slot: slot }])) };
            this.size = [340, 400];
        }
        removeOutput(slot) {
            for (const id of this.outputs[slot].links) delete this.graph.links[id];
            this.outputs.splice(slot, 1);
            this.outputs.forEach((output, index) => {
                for (const id of output.links) this.graph.links[id].origin_slot = index;
            });
        }
        addOutput(name, type) { this.outputs.push({ name, type, links: null }); }
        computeSize() { return [340, 60 + this.outputs.length * 20]; }
        setSize(size) { this.size = size; }
        setDirtyCanvas() { this.dirty = true; }
    }
    app.extension.beforeRegisterNodeDef(Node, { name: "ZiyuanVideoToReferenceFrames" });
    const node = new Node();
    node.onNodeCreated?.();
    node.onConfigure?.();
    await Promise.resolve();
    assert.deepEqual(node.outputs.map(output => output.name),
        ["video_frames_1", "video_frames_2", "video_frames_3",
         "video_audio_1", "video_audio_2", "video_audio_3"]);
    assert.deepEqual(node.outputs.map(output => output.type),
        ["IMAGE", "IMAGE", "IMAGE", "AUDIO", "AUDIO", "AUDIO"]);
    assert.deepEqual(node.outputs.map(output => output.links),
        [[3], [6], [9], ...(oldLayout === "frames-only" ? [null, null, null] : [[4], [7], [10]])]);
    assert.deepEqual(Object.keys(node.graph.links),
        oldLayout === "frames-only" ? ["3", "6", "9"] : ["3", "4", "6", "7", "9", "10"]);
    for (let slot = 0; slot < 3; slot++) {
        assert.equal(node.graph.links[(slot + 1) * 3].origin_slot, slot);
        if (oldLayout !== "frames-only") {
            assert.equal(node.graph.links[(slot + 1) * 3 + 1].origin_slot, slot + 3);
        }
    }
    assert.equal(node.inputs[0].link, 100);
    assert.deepEqual(node.size, [340, 180]);
    node.onConfigure();
    await Promise.resolve();
    assert.equal(node.outputs.length, 6);
});
}

function createNode(nodeName) {
    const imageNode = nodeName.startsWith("ZiyuanImage");
    const optional = Object.fromEntries(Array.from({ length: imageNode ? 14 : 30 }, (_, i) => [`参考图${i + 1}`, ["IMAGE"]]));
    if (!imageNode) {
        for (let i = 1; i <= 10; i++) optional[`参考音频${i}`] = ["AUDIO"];
        for (let i = 1; i <= 12; i++) optional[`参考视频${i}`] = ["VIDEO"];
    }
    class Node {
        constructor() {
            this.size = [420, 720];
            this.inputs = Object.entries(optional).map(([name, [type]]) => ({ name, type, link: null }));
            this.graph = { links: {}, getLink(id) { return this.links[id]; } };
            this.widgets = [["模型", "omni"], ["比例", "4:3"], ["分辨率", "720p"], ["时长秒数", 30], ["生成声音", false]]
                .map(([name, value]) => ({ name, value, type: name === "生成声音" ? "toggle" : "combo", options: {} }));
            this.widgets.push({ name: "提示词", value: "", type: "text" });
            if (imageNode) this.widgets.push(...[["质量", "高"], ["输出格式", "webp"], ["生成数量", 5]]
                .map(([name, value]) => ({ name, value, type: name === "生成数量" ? "number" : "combo", options: {} })));
            if (!imageNode) this.widgets.push(...["Mini素材模式", "Mini图片链接", "Mini视频链接", "Mini音频链接"]
                .map((name) => ({ name, value: name === "Mini素材模式" ? "组合参考" : "", type: "text",
                                 options: {}, inputEl: { style: {} } })));
        }
        addInput(name, type) { this.inputs.push({ name, type, link: null }); }
        removeInput(i) {
            assert.equal(this.inputs[i].link, null, "must never remove a connected input");
            this.inputs.splice(i, 1);
            this.inputs.forEach((input, index) => {
                if (input.link != null) this.graph.links[input.link].target_slot = index;
            });
        }
        setSize(size) { this.size = size; }
        computeSize() { return [420, 600]; }
        setDirtyCanvas() {}
    }
    app.extension.beforeRegisterNodeDef(Node, { name: nodeName, input: {
        required: { 模型: [Object.keys(profiles), { ziyuan_profiles: profiles,
            ziyuan_banana_models: ["T香蕉2", "T香蕉2.1", "T香蕉pro"],
            ziyuan_banana_ratios: ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9"] }] }, optional,
    } });
    const node = new Node();
    node.onNodeCreated();
    return node;
}
const widget = (node, name) => node.widgets.find((w) => w.name === name);
const names = (node) => node.inputs.map((input) => input.name);
for (const type of ["ZiyuanImageNode", "ZiyuanImageSubmitNode"]) {
    test(`${type}: banana controls match contract and switching back restores GPT controls`, async () => {
        const node = createNode(type);
        await connect(node, "参考图1", 1);
        widget(node, "提示词").value = "使用@图1";
        for (const model of ["T香蕉2", "T香蕉2.1", "T香蕉pro"]) {
            widget(node, "比例").value = "21:9";
            await select(node, model);
            assert.equal(widget(node, "比例").value, "自动");
            assert.equal(widget(node, "比例").options.values.includes("21:9"), false);
            assert.equal(widget(node, "质量").hidden, true);
            assert.equal(widget(node, "输出格式").hidden, true);
            assert.equal(widget(node, "生成数量").value, 1);
            assert.equal(widget(node, "生成数量").options.max, 1);
            assert.equal(node.inputs[0].link, 1);
            assert.equal(widget(node, "提示词").value, "使用@图1");
        }
        await select(node, "omni");
        assert.equal(widget(node, "质量").hidden, false);
        assert.equal(widget(node, "质量").value, "高");
        assert.equal(widget(node, "输出格式").type, "combo");
        assert.equal(widget(node, "生成数量").options.max, 10);
        assert.equal(widget(node, "比例").options.values.includes("21:9"), true);
    });
}
async function select(node, model) {
    widget(node, "模型").value = model;
    widget(node, "模型").callback(model);
    await Promise.resolve();
}
async function connect(node, name, id) {
    const slot = node.inputs.findIndex((i) => i.name === name);
    assert.notEqual(slot, -1);
    node.inputs[slot].link = id;
    node.graph.links[id] = { id, origin_id: id + 100, origin_slot: 0, target_slot: slot };
    node.onConnectionsChange();
    await Promise.resolve();
    checkLinks(node);
}
async function disconnect(node, name) {
    const input = node.inputs.find((i) => i.name === name);
    delete node.graph.links[input.link];
    input.link = null;
    node.onConnectionsChange();
    await Promise.resolve();
    checkLinks(node);
}
function checkLinks(node) {
    assert.equal(new Set(names(node)).size, node.inputs.length, "names remain unique");
    node.inputs.forEach((input, index) => {
        if (input.link == null) return;
        assert.equal(node.graph.links[input.link].target_slot, index);
        assert.equal(node.graph.links[input.link].origin_id, input.link + 100);
    });
}

test("mention candidates only contain wired media and identify their source", async () => {
    const node = createNode("ZiyuanUnifiedVideoNode");
    await select(node, "mini");
    await connect(node, "参考图1", 1);
    await connect(node, "参考视频1", 2);
    await connect(node, "参考音频1", 3);
    node.graph.getNodeById = (id) => ({ title: `素材${id}`, widgets: [{ name: "image", value: "角色.png" }] });
    assert.deepEqual(referenceItems(node).map((item) => item.token), ["@图1", "@音频1", "@视频1"]);
    assert.match(referenceItems(node)[0].label, /素材101.*角色.png/);
    await select(node, "omni");
    assert.equal(referenceItems(node).filter((item) => !item.disabled).length, 1);
});

for (const type of ["ZiyuanImageNode", "ZiyuanImageSubmitNode", "ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${type}: mentions follow retained connections and flag deleted assets`, async () => {
        const node = createNode(type);
        await Promise.resolve();
        for (let i = 1; i <= 3; i++) await connect(node, `参考图${i}`, i);
        widget(node, "提示词").value = "让@图3 拿着@图片2 ，@图1 在旁边";
        await disconnect(node, "参考图2");
        assert.equal(widget(node, "提示词").value, "让@图2 拿着@已断开(图片2) ，@图1 在旁边");
        await connect(node, "参考图3", 4);
        assert.match(widget(node, "提示词").value, /@已断开\(图片2\)/);
        await disconnect(node, "参考图1");
        assert.equal(widget(node, "提示词").value, "让@图1 拿着@已断开(图片2) ，@已断开(图1) 在旁边");
        const restored = createNode(type);
        restored.inputs = structuredClone(node.inputs);
        restored.graph.links = structuredClone(node.graph.links);
        widget(restored, "提示词").value = widget(node, "提示词").value;
        restored.onConfigure();
        await Promise.resolve();
        assert.equal(widget(restored, "提示词").value, widget(node, "提示词").value);
    });
}

test("sparse old workflow references are remapped on first configuration", async () => {
    const node = createNode("ZiyuanImageNode");
    node.inputs[4].link = 5;
    node.graph.links[5] = { id: 5, origin_id: 105, target_slot: 4 };
    widget(node, "提示词").value = "保留@图片5 的角色";
    node.onConfigure();
    await Promise.resolve();
    assert.equal(widget(node, "提示词").value, "保留@图1 的角色");
});

test("mention query uses the cursor and leaves other prompt text alone", () => {
    assert.deepEqual(mentionQuery("前文 @视频 后文", 6), { start: 3, query: "视频" });
    assert.equal(mentionQuery("@图1 已选择", 8), null);
    assert.deepEqual(mentionQuery("人物@", 3), { start: 2, query: "" });
});

for (const type of ["ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${type}: all model controls, native inputs and frame mode`, async () => {
        const node = createNode(type);
        await Promise.resolve();
        assert.deepEqual(names(node), ["参考图1"]);
        assert.equal(widget(node, "生成声音").hidden, true);
        for (const model of ["full", "mini", "newer"]) {
            await select(node, model);
            assert.deepEqual(names(node), ["参考图1", "参考音频1", "参考视频1"]);
            assert.deepEqual(widget(node, "分辨率").options.values, profiles[model].resolutions);
            assert.deepEqual(widget(node, "比例").options.values, profiles[model].ratios);
            assert.deepEqual(widget(node, "时长秒数").options.values, Array.from({length: model === "newer" ? 27 : 12}, (_, i) => i + 4));
            assert.equal(widget(node, "时长秒数").value, 4);
            assert.equal(widget(node, "生成声音").hidden, false);
            assert.equal(widget(node, "Mini素材模式").hidden, false);
            assert.equal(widget(node, "Mini音频链接").hidden, true);
            assert.equal(widget(node, "Mini图片链接").hidden, true);
            assert.equal(widget(node, "Mini视频链接").hidden, true);
        }
        await select(node, "full");
        widget(node, "分辨率").value = "4k";
        await select(node, "mini");
        assert.equal(widget(node, "分辨率").value, "720p");
        widget(node, "比例").value = "自动";
        await select(node, "newer");
        assert.equal(widget(node, "比例").value, "16:9");
        widget(node, "Mini素材模式").value = "首尾帧";
        widget(node, "Mini素材模式").callback("首尾帧");
        await Promise.resolve();
        assert.deepEqual(names(node), ["参考图1"]);
        await connect(node, "参考图1", 1);
        await connect(node, "参考图2", 2);
        assert.deepEqual(names(node), ["参考图1", "参考图2"]);
        node.onConfigure();
        await Promise.resolve();
        checkLinks(node);
    });
}

test("image submit: growing reference slots preserve prompt and key connections", async () => {
    const node = createNode("ZiyuanImageSubmitNode");
    await Promise.resolve();
    assert.deepEqual(names(node), ["参考图1"]);
    for (let i = 1; i <= 2; i++) await connect(node, `参考图${i}`, i);
    for (const [name, id] of [["提示词", 50], ["API密钥", 51]]) {
        node.inputs.push({ name, type: "STRING", link: id, widget: { name } });
        node.graph.links[id] = { id, origin_id: id + 100, origin_slot: 0, target_slot: node.inputs.length - 1 };
    }
    await connect(node, "参考图3", 3);
    assert.deepEqual(names(node), ["参考图1", "参考图2", "参考图3", "参考图4", "提示词", "API密钥"]);
    widget(node, "提示词").value = "让@图3 拿着@图片2 ，@图1 在旁边";
    await disconnect(node, "参考图2");
    assert.equal(widget(node, "提示词").value, "让@图2 拿着@已断开(图片2) ，@图1 在旁边");
    assert.equal(node.inputs[1].link, 3);
    await connect(node, "参考图3", 4);
    node.onConfigure();
    await Promise.resolve();
    assert.equal(node.inputs.find(i => i.name === "提示词").link, 50);
    assert.equal(node.inputs.find(i => i.name === "API密钥").link, 51);
    assert.equal(node.inputs[1].link, 3);
    checkLinks(node);
});

for (const type of ["ZiyuanImageNode", "ZiyuanImageSubmitNode", "ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${type}: deleting a middle image compacts links and numbering`, async () => {
        const node = createNode(type);
        await Promise.resolve();
        for (let i = 1; i <= 3; i++) await connect(node, `参考图${i}`, i);
        assert.deepEqual(names(node), ["参考图1", "参考图2", "参考图3", "参考图4"]);
        await disconnect(node, "参考图2");
        assert.deepEqual(node.inputs.map((i) => [i.name, i.link]), [["参考图1", 1], ["参考图2", 3], ["参考图3", null]]);
        assert.equal(node.inputs[1].label, "参考图2");
        await disconnect(node, "参考图1");
        assert.deepEqual(node.inputs.map((i) => [i.name, i.link]), [["参考图1", 3], ["参考图2", null]]);
        await disconnect(node, "参考图1");
        assert.deepEqual(names(node), ["参考图1"]);
    });
}

test("image and video compact independently without changing sources", async () => {
    const node = createNode("ZiyuanUnifiedVideoNode");
    await select(node, "mini");
    for (let i = 1; i <= 3; i++) {
        await connect(node, `参考图${i}`, i);
        await connect(node, `参考视频${i}`, i + 10);
    }
    assert.deepEqual(names(node), ["参考图1", "参考图2", "参考图3", "参考图4", "参考音频1", "参考视频1", "参考视频2", "参考视频3"]);
    await disconnect(node, "参考图2");
    await disconnect(node, "参考视频2");
    assert.deepEqual(node.inputs.map((i) => [i.name, i.link]), [
        ["参考图1", 1], ["参考图2", 3], ["参考图3", null],
        ["参考音频1", null], ["参考视频1", 11], ["参考视频2", 13], ["参考视频3", null],
    ]);
    // Simulate workflow serialization/restoration, including graph link endpoints.
    const saved = JSON.parse(JSON.stringify({ inputs: node.inputs, links: node.graph.links }));
    const restored = createNode("ZiyuanUnifiedVideoNode");
    widget(restored, "模型").value = "mini";
    restored.inputs = saved.inputs;
    restored.graph.links = saved.links;
    restored.onConfigure();
    await Promise.resolve();
    assert.deepEqual(restored.inputs, node.inputs);
    checkLinks(restored);
});

test("model changes retain and mark excess connections, then compact after disconnect", async () => {
    const node = createNode("ZiyuanUnifiedVideoNode");
    await select(node, "newer");
    for (let i = 1; i <= 10; i++) await connect(node, `参考图${i}`, i);
    await select(node, "mini");
    assert.equal(node.inputs.filter((i) => i.type === "IMAGE").length, 10);
    assert.match(node.inputs.find((i) => i.name === "参考图10").label, /请断开/);
    await connect(node, "参考视频1", 40);
    await disconnect(node, "参考图2");
    assert.equal(node.inputs.find((i) => i.name === "参考图9").link, 10);
    assert.equal(node.inputs.find((i) => i.name === "参考图9").label, "参考图9");
    assert.equal(node.inputs.some((i) => i.name === "参考图10"), false);
    await select(node, "omni");
    assert.match(node.inputs.find((i) => i.name === "参考视频1").label, /请断开/);
    await disconnect(node, "参考视频1");
    assert.equal(node.inputs.some((i) => i.type === "VIDEO"), false);
    checkLinks(node);
});

for (const [type, model, limit] of [["ZiyuanImageNode", "omni", 14], ["ZiyuanImageSubmitNode", "omni", 14], ["ZiyuanUnifiedVideoNode", "omni", 14],
    ["ZiyuanUnifiedVideoNode", "newer", 12], ["ZiyuanUnifiedVideoNode", "mini", 9]]) {
    test(`${type} ${model}: stop growing at ${limit} images`, async () => {
        const node = createNode(type);
        await select(node, model);
        for (let i = 1; i <= limit; i++) await connect(node, `参考图${i}`, i);
        assert.equal(node.inputs.filter((i) => i.type === "IMAGE").length, limit);
        await disconnect(node, "参考图1");
        const images = node.inputs.filter((i) => i.type === "IMAGE");
        assert.equal(images.length, limit);
        assert.equal(images.at(-1).link, null);
        assert.equal(images[0].link, 2);
    });
}

for (const type of ["ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${type}: each media family grows and shrinks with prompt and key wired`, async () => {
        const node = createNode(type);
        await select(node, "mini");
        assert.deepEqual(names(node), ["参考图1", "参考音频1", "参考视频1"]);
        for (const [name, id] of [["提示词", 50], ["API密钥", 51]]) {
            node.inputs.push({ name, type: "STRING", link: id, widget: { name } });
            node.graph.links[id] = { id, origin_id: id + 100, origin_slot: 0, target_slot: node.inputs.length - 1 };
        }
        for (const [prefix, limit, offset] of [["参考图", 9, 0], ["参考音频", 3, 10], ["参考视频", 3, 20]]) {
            for (let i = 1; i <= limit; i++) {
                await connect(node, `${prefix}${i}`, offset + i);
                const inputs = node.inputs.filter(input => input.name.startsWith(prefix));
                assert.equal(inputs.length, Math.min(i + 1, limit));
                assert.equal(inputs.filter(input => input.link == null).length, i < limit ? 1 : 0);
            }
        }
        const saved = JSON.parse(JSON.stringify({ inputs: node.inputs, links: node.graph.links }));
        const restored = createNode(type);
        widget(restored, "模型").value = "mini";
        restored.inputs = saved.inputs;
        restored.graph.links = saved.links;
        restored.onConfigure();
        await Promise.resolve();
        checkLinks(restored);
        assert.deepEqual(restored.inputs, node.inputs);
        for (const prefix of ["参考图", "参考音频", "参考视频"]) {
            while (node.inputs.some(input => input.name.startsWith(prefix) && input.link != null)) {
                await disconnect(node, `${prefix}1`);
            }
            assert.deepEqual(node.inputs.filter(input => input.name.startsWith(prefix)).map(input => input.name), [`${prefix}1`]);
        }
        assert.equal(node.inputs.find(input => input.name === "提示词").link, 50);
        assert.equal(node.inputs.find(input => input.name === "API密钥").link, 51);
        checkLinks(node);
    });
}

test("restore sparse older workflow and preserve unrelated widget input links", async () => {
    const node = createNode("ZiyuanUnifiedVideoNode");
    // onConfigure runs before the queued initial update, as in graph loading.
    node.inputs[4].link = 5;
    node.inputs[11].link = 12;
    node.inputs.push({ name: "提示词", type: "STRING", link: 50 });
    for (const [index, input] of node.inputs.entries()) {
        if (input.link != null) node.graph.links[input.link] = { id: input.link, origin_id: input.link + 100, origin_slot: 0, target_slot: index };
    }
    node.onConfigure();
    await Promise.resolve();
    assert.deepEqual(node.inputs.map((i) => [i.name, i.link]), [["参考图1", 5], ["参考图2", 12], ["参考图3", null], ["提示词", 50]]);
    checkLinks(node);
});

for (const type of ["ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${type}: saved URL values remain visible and connected frames are retained`, async () => {
        const node = createNode(type);
        await select(node, "mini");
        widget(node, "Mini图片链接").value = "https://assets.test/a.png";
        widget(node, "Mini音频链接").value = "asset://audio";
        node.onConfigure();
        await Promise.resolve();
        assert.equal(widget(node, "Mini图片链接").hidden, false);
        await select(node, "full");
        assert.equal(widget(node, "Mini音频链接").hidden, false, "allow clearing an incompatible saved audio URL");
        await connect(node, "参考图1", 1);
        await connect(node, "参考图2", 2);
        await connect(node, "参考图3", 3);
        await connect(node, "参考视频1", 4);
        widget(node, "Mini素材模式").value = "首尾帧";
        widget(node, "Mini素材模式").callback("首尾帧");
        await Promise.resolve();
        assert.match(node.inputs.find(i => i.name === "参考图3").label, /请断开/);
        assert.match(node.inputs.find(i => i.name === "参考视频1").label, /请断开/);
        await select(node, "omni");
        assert.equal(widget(node, "Mini图片链接").hidden, true);
        assert.equal(widget(node, "Mini图片链接").value, "https://assets.test/a.png");
        checkLinks(node);
    });
}

test("2.5 video inputs grow to 12; Mini retains excess links until disconnected", async () => {
    const node = createNode("ZiyuanUnifiedVideoNode");
    await select(node, "newer");
    for (let i = 1; i <= 12; i++) await connect(node, `参考视频${i}`, i);
    assert.equal(node.inputs.filter(i => i.type === "VIDEO").length, 12);
    await select(node, "mini");
    assert.match(node.inputs.find(i => i.name === "参考视频12").label, /请断开/);
    await select(node, "newer");
    await disconnect(node, "参考视频5");
    assert.equal(node.inputs.find(i => i.name === "参考视频5").link, 6);
    assert.equal(node.inputs.find(i => i.name === "参考视频12").link, null);
    checkLinks(node);
});

for (const nodeType of ["ZiyuanUnifiedVideoNode", "ZiyuanUnifiedVideoSubmitNode"]) {
    test(`${nodeType}: restore legacy Mini 480p as 720p and preserve other model resolutions`, async () => {
        const node = createNode(nodeType);
        widget(node, "模型").value = "mini";
        widget(node, "分辨率").value = "480p";
        node.onConfigure();
        await Promise.resolve();
        assert.equal(widget(node, "分辨率").value, "720p");
        assert.deepEqual(widget(node, "分辨率").options.values, ["720p"]);
        for (const model of ["full", "newer"]) {
            await select(node, model);
            widget(node, "分辨率").value = "480p";
            node.onConfigure();
            await Promise.resolve();
            assert.equal(widget(node, "分辨率").value, "480p");
            await select(node, "mini");
            assert.equal(widget(node, "分辨率").value, "720p");
        }
    });
    test(`${nodeType}: audio expands, compacts and survives mode/model changes`, async () => {
        const node = createNode(nodeType);
        await select(node, "newer");
        for (let i = 1; i <= 10; i++) await connect(node, `参考音频${i}`, i);
        assert.equal(node.inputs.filter(i => i.type === "AUDIO").length, 10);
        await disconnect(node, "参考音频2");
        assert.equal(node.inputs.find(i => i.name === "参考音频2").link, 3);
        assert.equal(node.inputs.find(i => i.name === "参考音频10").link, null);
        widget(node, "时长秒数").value = 30;
        node.onConfigure();
        await Promise.resolve();
        assert.equal(widget(node, "时长秒数").value, 30);
        await select(node, "full");
        assert.equal(widget(node, "时长秒数").value, 4);
        assert.match(node.inputs.find(i => i.name === "参考音频4").label, /请断开/);
        widget(node, "Mini素材模式").value = "首尾帧";
        widget(node, "Mini素材模式").callback("首尾帧");
        await Promise.resolve();
        assert.match(node.inputs.find(i => i.name === "参考音频1").label, /请断开/);
        const saved = JSON.parse(JSON.stringify({inputs: node.inputs, links: node.graph.links}));
        node.inputs = saved.inputs;
        node.graph.links = saved.links;
        node.onConfigure();
        await Promise.resolve();
        checkLinks(node);
        await select(node, "omni");
        while (node.inputs.some(i => i.type === "AUDIO")) await disconnect(node, "参考音频1");
        await select(node, "mini");
        assert.equal(node.inputs.some(i => i.type === "AUDIO"), false);
        widget(node, "Mini素材模式").value = "组合参考";
        widget(node, "Mini素材模式").callback("组合参考");
        await Promise.resolve();
        for (let i = 1; i <= 3; i++) await connect(node, `参考音频${i}`, i);
        assert.equal(node.inputs.filter(i => i.type === "AUDIO").length, 3);
    });
}
