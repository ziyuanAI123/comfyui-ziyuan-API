import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";

const edge = process.env.EDGE_PATH || "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe";
const frontend = process.env.COMFYUI_FRONTEND_ROOT ||
    "F:/ComfyUI-aki-v3/python/Lib/site-packages/comfyui_frontend_package/static";
const extension = readFileSync(process.env.ZIYUAN_EXTENSION_PATH ||
    new URL("../web/unified_video.js", import.meta.url), "utf8")
    .replace('import { app } from "../../scripts/app.js";', "const app = window.app;")
    .replace('import { ComfyWidgets } from "../../scripts/widgets.js";', "const ComfyWidgets = {};");

test("installed ComfyUI: native connections survive growing, shrinking and workflow reload",
    { skip: !existsSync(edge) || !existsSync(frontend), timeout: 60000 }, async () => {
    const assets = readdirSync(join(frontend, "assets"));
    const graphModule = assets.find(name => /^treeUtil-.*\.js$/.test(name));
    const vueModule = assets.find(name => /^vendor-vue-core-.*\.js$/.test(name));
    const vue = readFileSync(join(frontend, "assets", vueModule), "utf8");
    const piniaExport = /createPinia as (\w+)/.exec(vue)?.[1];
    assert.ok(piniaExport, "installed frontend exports createPinia");
    const fixture = `<!doctype html><meta charset="utf-8"><pre id="results">pending</pre><script type="module">
    const result = document.querySelector('#results');
    const errors = [];
    console.error = (...args) => errors.push(args.map(String).join(' '));
    const checks = [];
    function check(value, label) { if (!value) throw Error(label); checks.push(label); }
    window.app = { registerExtension(extension) { this.extension = extension; } };
    try {
        const native = await import('/assets/${graphModule}');
        const vue = await import('/assets/${vueModule}');
        vue.${piniaExport}().install({provide(){},config:{globalProperties:{}}});
        const LiteGraph = Object.values(native).find(item => item?.LGraph && item?.LGraphNode);
        check(!!LiteGraph, 'using the installed native LiteGraph classes');
        await import('/extension.js');
        const profiles = { mini: {ratios:['16:9'],resolutions:['720p'],duration:{min:4,max:15,default:4},
            images:9,audio_limit:3,videos:3,sound:true,qiaomo:true} };
        const types = ['ZiyuanImageNode','ZiyuanImageSubmitNode','ZiyuanUnifiedVideoNode','ZiyuanUnifiedVideoSubmitNode'];
        class Source extends LiteGraph.LGraphNode { constructor() { super('Test source'); this.addOutput('media','*'); } }
        LiteGraph.registerNodeType('ziyuan-test/source', Source);
        for (const type of types) {
            const image = type.startsWith('ZiyuanImage');
            const optional = Object.fromEntries(Array.from({length:14},(_,i)=>['参考图'+(i+1),['IMAGE']]));
            if (!image) for (const [prefix,media] of [['参考音频','AUDIO'],['参考视频','VIDEO']]) {
                for (let i=1;i<=3;i++) optional[prefix+i]=[media];
            }
            class Target extends LiteGraph.LGraphNode {
                constructor() {
                    super(type);
                    for (const [name,[media]] of Object.entries(optional)) this.addInput(name,media);
                    this.widgets = [['模型','mini'],['比例','16:9'],['分辨率','720p'],['时长秒数',4],
                        ['生成声音',true],['提示词',''],['API密钥','local-test-value']]
                        .map(([name,value])=>({name,value,type:'text',options:{}}));
                }
                computeSize() { return [420,600]; }
                setSize() {}
                setDirtyCanvas() {}
            }
            app.extension.beforeRegisterNodeDef(Target,{name:type,input:{required:{
                模型:[['mini'],{ziyuan_profiles:profiles}]},optional}});
            LiteGraph.registerNodeType(type,Target);
            const graph = new LiteGraph.LGraph();
            const node = LiteGraph.createNode(type);
            graph.add(node);
            await Promise.resolve();
            const owners = new Map();
            function verify(label) {
                for (const [id,owner] of owners) {
                    const link = graph.getLink(id);
                    check(link===owner.link && link.origin_id===owner.source.id &&
                        node.inputs[link.target_slot]===owner.input && owner.input.link===id &&
                        node.getInputLink(link.target_slot)===link, type+' '+label+' link '+id);
                }
            }
            async function connect(name) {
                const index = node.inputs.findIndex(input=>input.name===name);
                const input = node.inputs[index];
                const source = LiteGraph.createNode('ziyuan-test/source');
                source.outputs[0].type = input.type;
                graph.add(source);
                const link = source.connect(0,node,index);
                check(!!link,type+' connects '+name);
                owners.set(link.id,{input,source,link});
                await Promise.resolve();
                verify('after adding '+name);
            }
            await connect('参考图1');
            await connect('参考图2');
            for (const name of ['提示词','API密钥']) {
                node.addInput(name,'STRING',{widget:{name}});
                await connect(name);
            }
            await connect('参考图3');
            await connect('参考图4');
            if (!image) for (const prefix of ['参考音频','参考视频']) {
                for (let i=1;i<=3;i++) await connect(prefix+i);
            }
            node.widgets.find(widget=>widget.name==='提示词').value='@图3 和@图片2';
            const families = image ? ['参考图'] : ['参考图','参考音频','参考视频'];
            for (const prefix of families) {
                const slot = node.inputs.findIndex(input=>input.name===prefix+'2');
                owners.delete(node.inputs[slot].link);
                node.disconnectInput(slot);
                await Promise.resolve();
                verify('after removing '+prefix+'2');
            }
            check(node.widgets.find(widget=>widget.name==='提示词').value==='@图2 和@已断开(图片2)',type+' remaps mentions');
            const saved = JSON.parse(JSON.stringify(graph.serialize()));
            const expected = [...owners].map(([id,{source,input}])=>({id,source:source.id,name:input.name}));
            const restored = new LiteGraph.LGraph();
            restored.configure(saved);
            await Promise.resolve();
            const target = restored.getNodeById(node.id);
            for (const item of expected) {
                const input = target.inputs.find(input=>input.name===item.name);
                const link = restored.getLink(item.id);
                check(input?.link===item.id && link?.origin_id===item.source &&
                    target.inputs[link.target_slot]===input,type+' reload '+item.name);
            }
            check(target.widgets.find(widget=>widget.name==='API密钥').value==='local-test-value',type+' retains key widget');
            for (const prefix of families) {
                while (node.inputs.some(input=>input.name.startsWith(prefix)&&input.link!=null)) {
                    const slot=node.inputs.findIndex(input=>input.name===prefix+'1');
                    owners.delete(node.inputs[slot].link);
                    node.disconnectInput(slot);
                    await Promise.resolve();
                    verify('after shrinking '+prefix);
                }
                check(node.inputs.filter(input=>input.name.startsWith(prefix)).length===1,type+' retains one spare '+prefix);
            }
        }
        check(errors.length===0,'no native endpoint or graph errors: '+errors.join('; '));
        result.textContent=JSON.stringify({passed:checks.length,types});
        result.dataset.status='passed';
    } catch (error) { result.textContent=error.stack+'; errors: '+errors.join('; '); result.dataset.status='failed'; }
    </script>`;
    const server = createServer((request, response) => {
        const pathname = new URL(request.url, "http://127.0.0.1").pathname;
        if (pathname === "/" || pathname === "/extension.js") {
            response.setHeader("Content-Type", pathname === "/" ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8");
            response.end(pathname === "/" ? fixture : extension);
            return;
        }
        const path = resolve(frontend, "." + pathname);
        if (!path.startsWith(resolve(frontend) + sep) || !existsSync(path)) { response.writeHead(404).end(); return; }
        response.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "application/json");
        response.end(readFileSync(path));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const profile = mkdtempSync(join(tmpdir(), "ziyuan-reference-test-"));
    try {
        const output = await new Promise((resolve, reject) => {
            const child = spawn(edge, ["--headless=new","--disable-gpu","--no-first-run","--no-default-browser-check",
                "--user-data-dir="+profile,"--dump-dom","--virtual-time-budget=10000",`http://127.0.0.1:${server.address().port}`], {windowsHide:true});
            let stdout="",stderr="";
            const timer=setTimeout(()=>{child.kill();reject(Error("Native browser regression timed out"));},45000);
            child.stdout.on("data",chunk=>{stdout+=chunk;});
            child.stderr.on("data",chunk=>{stderr+=chunk;});
            child.on("error",reject);
            child.on("close",code=>{clearTimeout(timer);code===0?resolve(stdout):reject(Error(stderr));});
        });
        const result = /<pre id="results"[^>]*>([\s\S]*?)<\/pre>/.exec(output)?.[0];
        assert.match(result || output, /data-status="passed"/);
        console.log(result);
    } finally {
        server.closeAllConnections();
        await new Promise(resolve=>server.close(resolve));
        // Only this test's newly created isolated profile is removed.
        rmSync(profile,{recursive:true,force:true,maxRetries:5,retryDelay:100});
    }
});
