import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../web/unified_video.js", import.meta.url), "utf8")
    .replace('import { app } from "../../scripts/app.js";', "const app = { registerExtension() {} };")
    .replace('import { ComfyWidgets } from "../../scripts/widgets.js";', "const ComfyWidgets = {};");
const { updateReferences } = await import("data:text/javascript;base64," +
    Buffer.from(source + "\nexport { updateReferences };").toString("base64"));

// Frontend 1.59 derives input.link from the current index. Endpoint writes
// reject occupied targets; native removeInput remaps the retained links atomically.
class Node {
    inputs = [];
    widgets = [{ name: "提示词", value: "" }];
    graph = { links: new Map(), getLink(id) { return this.links.get(id); } };
    owners = new Map();

    addInput(name, type) {
        const node = this;
        const input = { name, type,
            get link() {
                const index = node.inputs.indexOf(input);
                return [...node.graph.links.values()].find(link => link.target_slot === index)?.id ?? null;
            },
            set link(value) { if (value === null) node.graph.links.delete(input.link); },
        };
        this.inputs.push(input);
        return input;
    }

    removeInput(index) {
        assert.equal(this.inputs[index].link, null, "must not remove a connected input");
        this.inputs.splice(index, 1);
        for (const link of this.graph.links.values()) {
            if (link.slot > index) link.slot--;
        }
    }

    connect(name, id) {
        const node = this;
        const input = this.inputs.find(input => input.name === name);
        assert.ok(input, name);
        assert.equal(input.link, null);
        const link = { id, origin_id: id + 100, origin_slot: 0,
            slot: this.inputs.indexOf(input),
            get target_slot() { return this.slot; },
            set target_slot(value) {
                const occupant = [...node.graph.links.values()].find(other => other !== link && other.slot === value);
                assert.equal(occupant, undefined, `target slot ${value} is already occupied`);
                this.slot = value;
            },
        };
        this.graph.links.set(id, link);
        this.owners.set(id, input);
    }

    disconnect(name) {
        const input = this.inputs.find(input => input.name === name);
        this.owners.delete(input.link);
        this.graph.links.delete(input.link);
    }

    check() {
        assert.equal(new Set(this.inputs.map(input => input.name)).size, this.inputs.length);
        assert.equal(new Set([...this.graph.links.values()].map(link => link.target_slot)).size, this.graph.links.size);
        for (const [id, input] of this.owners) {
            const link = this.graph.getLink(id);
            assert.equal(this.inputs[link.target_slot], input, `link ${id} must retain its original input object`);
            assert.equal(input.link, id);
            assert.equal(link.origin_id, id + 100);
        }
        assert.equal(this.inputs.find(input => input.name === "提示词").link, 50);
        assert.equal(this.inputs.find(input => input.name === "API密钥").link, 51);
    }

    setDirtyCanvas() {}
}

function createNode(images, audio = 0, videos = 0) {
    const node = new Node();
    updateReferences(node, images, audio, videos);
    for (const [name, id] of [["提示词", 50], ["API密钥", 51]]) {
        node.addInput(name, "STRING");
        node.connect(name, id);
    }
    return node;
}

test("store-backed slots: adding a third image preserves prompt, key and every source", () => {
    const node = createNode(14);
    for (let i = 1; i <= 5; i++) {
        node.connect(`参考图${i}`, i);
        updateReferences(node, 14, 0);
        node.check();
        assert.equal(node.inputs.filter(input => input.type === "IMAGE").length, i + 1);
    }
    node.widgets[0].value = "@图3 和@图片2";
    node.disconnect("参考图2");
    updateReferences(node, 14, 0);
    node.check();
    assert.equal(node.widgets[0].value, "@图2 和@已断开(图片2)");
});

test("store-backed slots: mixed image/audio/video growth, shrinking and model limits retain ownership", () => {
    const node = createNode(9, 3, 3);
    for (let i = 1; i <= 3; i++) {
        for (const [prefix, offset] of [["参考图", 0], ["参考音频", 10], ["参考视频", 20]]) {
            node.connect(`${prefix}${i}`, offset + i);
            updateReferences(node, 9, 3, 3);
            node.check();
        }
    }
    updateReferences(node, 2, 0, 0);
    node.check();
    assert.match(node.inputs.find(input => input.name === "参考视频1").label, /请断开/);
    updateReferences(node, 9, 3, 3);
    node.check();
    for (const prefix of ["参考图", "参考音频", "参考视频"]) {
        node.disconnect(`${prefix}2`);
        updateReferences(node, 9, 3, 3);
        node.check();
        while (node.inputs.some(input => input.name.startsWith(prefix) && input.link != null)) {
            node.disconnect(`${prefix}1`);
            updateReferences(node, 9, 3, 3);
            node.check();
        }
        assert.deepEqual(node.inputs.filter(input => input.name.startsWith(prefix)).map(input => input.name), [`${prefix}1`]);
    }
});

test("store-backed slots: restoring a sparse permuted layout does not collide or replace links", () => {
    const node = new Node();
    for (const [name, type, id] of [
        ["提示词", "STRING", 50], ["参考视频4", "VIDEO", 21], ["参考图8", "IMAGE", 1],
        ["参考音频2", "AUDIO", 11], ["API密钥", "STRING", 51], ["参考图3", "IMAGE", null],
    ]) {
        node.addInput(name, type);
        if (id != null) node.connect(name, id);
    }
    node.widgets[0].value = "@图8 @视频4 @音频2";
    updateReferences(node, 9, 3, 3);
    node.check();
    assert.equal(node.widgets[0].value, "@图1 @视频1 @音频1");
    const links = [...node.graph.links.values()];
    updateReferences(node, 9, 3, 3);
    node.check();
    assert.deepEqual([...node.graph.links.values()], links);
});
