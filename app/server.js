#!/usr/bin/env node
'use strict';

/**
 * DGRMHook 接收端 + 规则引擎
 *
 * 用法：
 *   node bridge.js --profile ..\profiles\celesphonia.json
 *   node bridge.js --profile ..\profiles\celesphonia.json --http http://127.0.0.1:9000/action
 *   node bridge.js --profile ..\profiles\celesphonia.json --verbose
 *
 * 它接收 DGRMHook.js 发来的 JSONL，维护变量/开关/地图/角色状态/文本，
 * 按 profile 里的 when 表达式做边沿触发，输出到控制台 / HTTP / 命名管道。
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { spawn, execFile } = require('child_process');
const BROWSE_SCRIPT = path.join(__dirname, 'browse.ps1');
const OpossumDevice = require('./device');
const ProjectStore = require('./projectstore');
const { WaveLibrary, parsePulse } = require('./waves');
const installer = require('./installer');
const unityInstaller = require('./unity-installer');

// ---------------------------------------------------------------------------
// 参数
// ---------------------------------------------------------------------------
const argv = process.argv.slice(2);
function arg(name, fallback) {
    const i = argv.indexOf('--' + name);
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
}
let LEGACY_PROFILE = path.resolve(path.join(__dirname, '..', 'profiles', 'celesphonia.json'));
if (!fs.existsSync(LEGACY_PROFILE)) {
    LEGACY_PROFILE = path.resolve(path.join(__dirname, '..', '..', 'profiles', 'celesphonia.json'));
}
if (arg('profile', null)) { LEGACY_PROFILE = path.resolve(arg('profile', null)); }
const DATA_DIR = path.join(__dirname, 'data');
const PORT = parseInt(arg('port', '17870'), 10);
const HTTP_PORT = parseInt(arg('http-port', '0'), 10);
const WEB_DIR = path.resolve(arg('web', path.join(__dirname, '..', 'web')));
const OPEN_BROWSER = argv.includes('--open');
const HTTP_URL = arg('http', null);
const VERBOSE = argv.includes('--verbose');

const store = new ProjectStore(DATA_DIR, LEGACY_PROFILE);
const waves = new WaveLibrary(DATA_DIR);
const OcrService = require('./ocr');
const OCR_DAEMON = path.join(__dirname, 'ocr-daemon.ps1');
const ocr = new OcrService({ daemon: OCR_DAEMON, port: 17892 });

let DEVICE_DAEMON = path.join(__dirname, 'opossum-daemon.ps1');
if (!fs.existsSync(DEVICE_DAEMON)) {
    DEVICE_DAEMON = path.join(__dirname, '..', 'OpossumBle', 'opossum-daemon.ps1');
}
const device = new OpossumDevice({
    daemon: DEVICE_DAEMON,
    port: 17890,
    waves: waves,
    dataDir: DATA_DIR,
    onChange(st) {
        broadcast({ type: 'device', device: st, ts: Date.now() });
    }
});

function buildActiveProfile() {
    const p = store.activeProject();
    const s = store.activeScene(p);
    return {
        name: p ? p.name : '',
        game: p ? p.name : '',
        gameDir: p ? p.gameDir : '',
        vars: (p && p.vars) || {},
        switches: (p && p.switches) || {},
        output: (s && s.output) || { mode: 'device' },
        rules: (s && s.rules) || []
    };
}

let profile = buildActiveProfile();
const varById = new Map();       // id -> name
const varByName = new Map();     // name -> id
const swById = new Map();
const swByName = new Map();
let rules = [];

const MAX_CATALOG_VARS = 15000;
const MAX_CATALOG_SWITCHES = 100;
const CATALOG_READ_MS = 10 * 60 * 1000;
let catalogReadUntil = 0;
let catalogProject = '';

function catalogReading() {
    return catalogReadUntil > Date.now() &&
        (!catalogProject || catalogProject === store.data.activeProject);
}

function learnCatalog(kind, name, id) {
    if (!catalogReading()) { return false; }
    const clean = String(name || '').trim();
    const n = Number(id);
    if (!clean || !Number.isFinite(n)) { return false; }
    const p = store.activeProject();
    if (!p) { return false; }
    const key = kind === 'switch' ? 'switches' : 'vars';
    const max = kind === 'switch' ? MAX_CATALOG_SWITCHES : MAX_CATALOG_VARS;
    if (!p[key] || typeof p[key] !== 'object') { p[key] = {}; }
    if (Object.prototype.hasOwnProperty.call(p[key], clean)) { return false; }
    if (Object.keys(p[key]).length >= max) { return false; }
    p[key][clean] = n;
    profile[key] = p[key];
    store.save();
    if (kind === 'switch') {
        swById.set(n, clean);
        swByName.set(clean, n);
    } else {
        varById.set(n, clean);
        varByName.set(clean, n);
    }
    broadcast({ type: 'catalog', kind: kind, name: clean, id: n, vars: profile.vars, switches: profile.switches, ts: Date.now() });
    return true;
}

function extractVarRefs(text) {
    const ids = [];
    const re = /\\[vV]\[(\d+)\]/g;
    let m;
    while ((m = re.exec(String(text || ''))) !== null) {
        const id = Number(m[1]);
        if (ids.indexOf(id) < 0) { ids.push(id); }
    }
    return ids;
}

function num(v) {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
}

const OP_MAP = { gte: '>=', lte: '<=', eq: '==', neq: '!=' };

function compileTrigger(t) {
    if (!t || typeof t !== 'object') { return 'false'; }
    const src = t.source;
    const op = t.op;
    const v = t.value;
    if (src === 'expression') { return String(v || 'true'); }
    if (src === 'msg' || src === 'ticker' || src === 'battlelog') {
        if (op === 'contains') { return `${src}.includes(${JSON.stringify(String(v == null ? '' : v))})`; }
        if (op === 'regex') { return `new RegExp(${JSON.stringify(String(v == null ? '' : v))}).test(${src})`; }
        if (op === 'icon') {
            const arr = src === 'msg' ? 'msgIcons' : 'tickerIcons';
            return `${arr}.includes(${Number(v) || 0})`;
        }
        if (op === 'color') {
            const arr = src === 'msg' ? 'msgColors' : 'tickerColors';
            return `${arr}.includes(${Number(v) || 0})`;
        }
    }
    if (src === 'ocr') {
        if (op === 'contains') { return `ocr.includes(${JSON.stringify(String(v == null ? '' : v))})`; }
        if (op === 'regex') { return `new RegExp(${JSON.stringify(String(v == null ? '' : v))}).test(ocr)`; }
    }
    if (src === 'unity') {
        if (op === 'contains') { return `unity.includes(${JSON.stringify(String(v == null ? '' : v))})`; }
        if (op === 'regex') { return `new RegExp(${JSON.stringify(String(v == null ? '' : v))}).test(unity)`; }
    }
    if (src === 'tickerId') {
        if (op === 'equals') { return `tickerId === ${JSON.stringify(String(v || ''))}`; }
        if (op === 'prefix') { return `tickerId.startsWith(${JSON.stringify(String(v || ''))})`; }
        if (op === 'contains') { return `tickerId.includes(${JSON.stringify(String(v || ''))})`; }
    }
    if (src === 'var') {
        const id = (t.id !== undefined && t.id !== null && t.id !== '' && Number.isFinite(Number(t.id)))
            ? Number(t.id)
            : varByName.get(String(t.name || ''));
        if (id === undefined) { return 'false'; }
        return `v(${id}) ${OP_MAP[op] || '>='} ${Number(v) || 0}`;
    }
    if (src === 'switch') {
        const id = (t.id !== undefined && t.id !== null && t.id !== '' && Number.isFinite(Number(t.id)))
            ? Number(t.id)
            : swByName.get(String(t.name || ''));
        if (id === undefined) { return 'false'; }
        return `sw(${id}) === ${op === 'off' ? 'false' : 'true'}`;
    }
    return 'false';
}

function actionsFromOutputs(outputs) {
    const actions = [];
    const releases = [];
    for (const ch of ['A', 'B']) {
        const o = outputs && outputs[ch];
        if (!o || !o.enabled) { continue; }
        const steps = (Array.isArray(o.steps) ? o.steps : []).map((s) => ({
            wave: s && s.wave ? String(s.wave) : 'const',
            strength: Math.max(0, Math.min(200, num(s && s.strength))),
            seconds: Math.max(0.1, num(s && s.seconds) || 1)
        })).filter((s) => s.strength > 0);
        if (steps.length) {
            const loopRaw = (o.loop === undefined || o.loop === null || o.loop === '') ? 1 : num(o.loop);
            actions.push({
                channel: ch,
                steps: steps,
                loop: Math.max(0, Math.floor(loopRaw)),
                overlap: o.overlap === 'restart' ? 'restart' : 'skip'
            });
            releases.push({ channel: ch, strength: 0 });
            continue;
        }
        const strength = Math.max(0, Math.min(200, num(o.strength)));
        if (strength <= 0) { continue; }
        actions.push({
            channel: ch,
            strength: strength,
            wave: o.wave || 'const',
            seconds: num(o.seconds) || 0
        });
        releases.push({ channel: ch, strength: 0 });
    }
    return {
        action: actions.length ? actions : { channel: 'A', strength: 0 },
        release: releases.length ? releases : null
    };
}

function buildRules(list) {
    return (list || []).map((r, i) => {
        let when = r.when;
        let action = r.action;
        let release = r.release || null;
        if (r.trigger) {
            when = compileTrigger(r.trigger);
            const compiled = actionsFromOutputs(r.outputs || {});
            action = compiled.action;
            release = compiled.release;
        }
        return {
            id: r.id || ('rule#' + (i + 1)),
            enabled: r.enabled !== false,
            when: when,
            trigger: r.trigger || null,
            outputs: r.outputs || null,
            mode: (r.mode === 'repeat' && r.trigger && (r.trigger.source === 'var' || r.trigger.source === 'switch')) ? 'repeat' : 'hold',
            action: action,
            release: release,
            cooldownMs: num(r.cooldownMs) || 800,
            repeatMs: num(r.repeatMs) || 1000,
            lastFire: 0,
            lastErrorAt: 0,
            active: false,
            broken: false
        };
    });
}

function applyProfile(p) {
    profile = p;
    varById.clear();
    varByName.clear();
    swById.clear();
    swByName.clear();
    for (const [name, id] of Object.entries(p.vars || {})) {
        varById.set(Number(id), name);
        varByName.set(name, Number(id));
    }
    for (const [name, id] of Object.entries(p.switches || {})) {
        swById.set(Number(id), name);
        swByName.set(name, Number(id));
    }
    rules = buildRules(p.rules);
}

applyProfile(profile);

function projectSummary() {
    return store.list().map((p) => ({
        id: p.id, name: p.name, gameDir: p.gameDir,
        activeScene: p.activeScene,
        scenes: p.scenes.map((s) => ({ id: s.id, name: s.name, count: (s.rules || []).length }))
    }));
}

function reloadActive() {
    profile = buildActiveProfile();
    if (profile.gameDir) { gameDir = path.resolve(profile.gameDir); }
    applyProfile(profile);
    applyOutputSettings(profile.output || {});
    clearTransportState();
    transport.state = 'play';
    resetChannels();
    const p = store.activeProject();
    const s = store.activeScene(p);
    broadcast({
        type: 'config', profile: profile, output: profile.output,
        project: p ? { id: p.id, name: p.name, gameDir: p.gameDir } : null,
        scene: s ? { id: s.id, name: s.name } : null,
        projects: projectSummary(), ts: Date.now()
    });
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const state = {
    connected: false,
    vars: {},          // id -> number
    switches: {},      // id -> boolean
    palette: null,     // 32 colors sampled from the game's Window.png
    mapId: 0,
    mapName: '',
    actor: null,
    message: '',
    messageRaw: '',
    messageSpeaker: '',
    messageMapId: 0,
    messageEventId: 0,
    messageEventName: '',
    actors: [],
    party: [],
    battlelog: '',
    battlelogRaw: '',
    lastBattlelogAt: 0,
    ticker: '',
    tickerRaw: '',
    tickerId: '',
    tickerKind: '',
    tickerPattern: '',
    tickerActor: 0,
    tickerMetaAt: 0,
    ocr: '',
    ocrRaw: '',
    ocrAt: 0,
    unityText: '',
    unityName: '',
    unityChoices: [],
    unityAt: 0,
    lastMessageAt: 0,
    lastTickerAt: 0,
    events: 0
};

const channelOwner = {};

function resetChannels() {
    for (const k of Object.keys(channelOwner)) { delete channelOwner[k]; }
}

// ---------------------------------------------------------------------------
// SSE（给浏览器界面用）
// ---------------------------------------------------------------------------
const sseClients = new Set();
const BROADCAST_TYPES = new Set(['hello', 'map', 'message', 'message_end', 'ticker', 'ticker_meta', 'snapshot', 'var', 'switch', 'battlelog', 'unity', 'palette']);

function broadcast(obj) {
    const line = 'data: ' + JSON.stringify(obj) + '\n\n';
    for (const res of sseClients) {
        try { res.write(line); } catch (e) { sseClients.delete(res); }
    }
}

// ---------------------------------------------------------------------------
// 文本展开/清洗
// ---------------------------------------------------------------------------
function expandVars(text, maxPasses) {
    let value = String(text === undefined || text === null ? '' : text);
    const passes = Math.max(1, Math.min(20, Number(maxPasses) || 10));
    for (let i = 0; i < passes; i++) {
        const previous = value;
        value = value.replace(/\\[vV]\[(\d+)\]/g, (_, id) => {
            const n = Number(id);
            return String(state.vars[n] !== undefined ? state.vars[n] : 0);
        });
        if (value === previous) { break; }
    }
    return value;
}

function expandText(text) {
    if (typeof text !== 'string') { return ''; }
    let s = expandVars(text);
    // 图标/颜色/控制符：保留成可匹配的占位，再统一清洗
    s = s.replace(/\\[iI]\[(\d+)\]/g, ' [icon:$1] ');
    s = s.replace(/\\[cC]\[(\d+)\]/g, ' [color:$1] ');
    s = s.replace(/\\[nN]\[(\d+)\]/g, (_, id) => ' ' + (state.actors[Number(id)] || ('角色' + id)) + ' ');
    s = s.replace(/\\[pP]\[(\d+)\]/g, (_, i) => {
        const member = state.party[Number(i) - 1];
        return ' ' + ((member && member.name) || ('队员' + i)) + ' ';
    });
    s = s.replace(/\\[gG]/g, ' ');
    s = s.replace(/\\[{}$>!<.^|]/g, '');
    s = s.replace(/\\+/g, ' ');
    return s.replace(/\s+/g, ' ').trim();
}

// YEP_MessageCore 的名字框：\n<名字>（名字里可以再含 \N[n] / \V[n] / \P[n]）
function splitNameBox(raw) {
    let speaker = '';
    const text = String(raw || '').replace(/\\[nN]<([\s\S]*?)>/g, (_, inner) => {
        if (!speaker) {
            speaker = String(inner)
                .replace(/\\[vV]\[(\d+)\]/g, (__, id) => String(num(state.vars[Number(id)])))
                .replace(/\\[nN]\[(\d+)\]/g, (__, id) => state.actors[Number(id)] || '')
                .replace(/\\[pP]\[(\d+)\]/g, (__, i) => {
                    const member = state.party[Number(i) - 1];
                    return (member && member.name) || '';
                })
                .replace(/\\[iI]\[(\d+)\]/g, '')
                .replace(/\\[cC]\[(\d+)\]/g, '')
                .replace(/\\+/g, '')
                .trim();
        }
        return '';
    });
    return { speaker, text };
}

// ---------------------------------------------------------------------------
// 图标 / 颜色（从原文提取，供规则和界面使用）
// ---------------------------------------------------------------------------
function extractCodes(text) {
    const icons = [];
    const colors = [];
    if (typeof text === 'string') {
        let m;
        const source = expandVars(text);
        const re = /\\[iI]\[(\d+)\]|\\[cC]\[(\d+)\]/g;
        while ((m = re.exec(source)) !== null) {
            if (m[1] !== undefined) { icons.push(Number(m[1])); }
            if (m[2] !== undefined) { colors.push(Number(m[2])); }
        }
    }
    return { icons, colors };
}

function buildContext() {
    const msgCodes = extractCodes(state.messageRaw);
    const tickCodes = extractCodes(state.tickerRaw);
    const blCodes = extractCodes(state.battlelogRaw);
    const ctx = {
        v: (id) => num(state.vars[Number(id)]),
        sw: (id) => !!state.switches[Number(id)],
        mapId: state.mapId,
        map: state.mapName,
        actor: state.actor || {},
        msg: state.message,
        rawMsg: state.messageRaw,
        speaker: state.messageSpeaker,
        battlelog: state.battlelog,
        battlelogRaw: state.battlelogRaw,
        ticker: state.ticker,
        rawTicker: state.tickerRaw,
        tickerId: state.tickerId,
        tickerKind: state.tickerKind,
        tickerPattern: state.tickerPattern,
        tickerActor: state.tickerActor,
        ocr: state.ocr,
        ocrRaw: state.ocrRaw,
        unity: state.unityText,
        unityName: state.unityName,
        unityChoices: state.unityChoices,
        msgIcons: msgCodes.icons,
        msgColors: msgCodes.colors,
        tickerIcons: tickCodes.icons,
        tickerColors: tickCodes.colors,
        battlelogIcons: blCodes.icons,
        battlelogColors: blCodes.colors,
        eventId: state.messageEventId,
        eventName: state.messageEventName,
        now: Date.now(),
        Math, Number, String, Boolean, JSON, Array, Object, RegExp
    };
    for (const [id, name] of varById) { ctx[name] = num(state.vars[id]); }
    for (const [id, name] of swById) { ctx[name] = !!state.switches[id]; }
    // 表达式里引用了已从目录清除的名字时，避免 ReferenceError 打断规则保存/评估
    for (const rule of rules) {
        const t = rule.trigger;
        if (!t || t.source !== 'expression' || !t.value) { continue; }
        const identifiers = String(t.value).match(/[A-Za-z_$][\w$]*/g) || [];
        for (const id of identifiers) {
            if (!Object.prototype.hasOwnProperty.call(ctx, id)) { ctx[id] = undefined; }
        }
    }
    return ctx;
}

function evalRule(rule, context) {
    try {
        return Boolean(vm.runInContext(rule.when, context, { timeout: 50 }));
    } catch (e) {
        const now = Date.now();
        if (!rule.broken || now - rule.lastErrorAt > 10000) {
            console.error(`[规则错误] ${rule.id}: ${e.message}`);
            rule.lastErrorAt = now;
            rule.broken = true;
        }
        return false;
    }
}

// ---------------------------------------------------------------------------
// 输出适配器
// ---------------------------------------------------------------------------
const outputs = [];

function clampNumber(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n)) { return fallback; }
    return Math.max(min, Math.min(max, Math.round(n * 10) / 10));
}

const outputSettings = {
    mode: (profile.output && profile.output.mode) || 'display',
    playbackMode: (profile.output && profile.output.playbackMode) === 'realtime' ? 'realtime' : 'hold',
    conflictMode: ['skip', 'queue', 'preempt', 'split'].includes(profile.output && profile.output.conflictMode)
        ? profile.output.conflictMode
        : 'skip',
    queueLimit: [10, 20, 30, 50, 100, 200].includes(Number(profile.output && profile.output.queueLimit))
        ? Number(profile.output.queueLimit)
        : 20,
    releaseGapMode: ['zero', 'manual', 'random'].includes(profile.output && profile.output.releaseGapMode)
        ? profile.output.releaseGapMode
        : 'zero',
    releaseGap: clampNumber(profile.output && profile.output.releaseGap, 0, 10, 0),
    releaseGapMin: clampNumber(profile.output && profile.output.releaseGapMin, 0, 10, 0),
    releaseGapMax: clampNumber(profile.output && profile.output.releaseGapMax, 0, 10, 1),
    sensoryMode: ['off', 'normal', 'complete'].includes(profile.output && profile.output.sensoryMode)
        ? profile.output.sensoryMode
        : 'off',
    sensoryDifficulty: [50, 100, 200].includes(Number(profile.output && profile.output.sensoryDifficulty))
        ? Number(profile.output.sensoryDifficulty)
        : 100,
    sensoryPressure: !!(profile.output && profile.output.sensoryPressure),
    sensoryFrequency: ['low', 'mid', 'high'].includes(profile.output && profile.output.sensoryFrequency)
        ? profile.output.sensoryFrequency
        : 'mid',
    sensoryReduce: Number.isFinite(Number(profile.output && profile.output.sensoryReduce))
        ? Math.max(0, Math.min(200, Number(profile.output.sensoryReduce)))
        : 10,
    sensoryShowFailRate: !!(profile.output && profile.output.sensoryShowFailRate),
    sensoryLeak: ['off', 'pending', 'current', 'history'].includes(profile.output && profile.output.sensoryLeak)
        ? profile.output.sensoryLeak
        : 'off',
    sensoryBoostMode: (profile.output && profile.output.sensoryBoostMode) === 'random' ? 'random' : 'fixed',
    sensoryBoost: [10, 20, 30, 40, 50].includes(Number(profile.output && profile.output.sensoryBoost))
        ? Number(profile.output.sensoryBoost)
        : 10,
    sensoryBoostMin: [10, 20, 30, 40, 50].includes(Number(profile.output && profile.output.sensoryBoostMin))
        ? Number(profile.output.sensoryBoostMin)
        : 10,
    sensoryBoostMax: [10, 20, 30, 40, 50].includes(Number(profile.output && profile.output.sensoryBoostMax))
        ? Number(profile.output.sensoryBoostMax)
        : 50,
    maxStrengthA: Number.isFinite(Number(profile.output && profile.output.maxStrengthA))
        ? Math.max(0, Math.min(200, Math.round(Number(profile.output.maxStrengthA))))
        : 200,
    maxStrengthB: Number.isFinite(Number(profile.output && profile.output.maxStrengthB))
        ? Math.max(0, Math.min(200, Math.round(Number(profile.output.maxStrengthB))))
        : 200
};

const transport = {
    state: 'play',              // play | pause | stop
    queue: [],                  // paired batches waiting
    current: null,              // paired batch currently playing
    currentTimer: null,
    gapTimer: null,
    paused: null,               // current batch captured by pause
    splitQueues: { A: [], B: [] },
    splitCurrent: { A: null, B: null },
    splitTimer: { A: null, B: null }
};

// ---------------------------------------------------------------------------
// 感官遮断
// ---------------------------------------------------------------------------
const sensory = {
    active: false,
    mode: 'off',
    releasing: false,
    difficulty: 100,
    C: 0,
    F: 0,
    streak: 0,
    processed: 0,
    played: 0,
    pressureEvents: 0,
    pressureLevel: 0,
    window: [],
    lastAction: 0,
    queue: [],
    history: [],
    leakQueue: [],
    leakBusy: false,
    leakTimer: null,
    result: '',
    backlash: 0,
    backlashRemaining: 0,
    backlogRemaining: 0,
    releaseTotal: 0,
    releaseRemaining: 0,
    pendingF: 0,
    forcedNextFail: false,
    buttonCounts: { provoke: 0, endure: 0 },
    buttonRates: { provoke: 0, endure: 0 },
    savedConflict: 'skip',
    savedQueueLimit: 20
};

function sensorySnapshot() {
    return {
        active: sensory.active,
        mode: sensory.mode,
        releasing: sensory.releasing,
        difficulty: sensory.difficulty,
        C: sensory.C,
        F: sensory.F,
        streak: sensory.streak,
        processed: sensory.processed,
        played: sensory.played,
        queueCount: sensory.queue.reduce((n, b) => n + b.actions.length, 0)
            + sensory.releaseRemaining
            + sensory.backlogRemaining,
        result: sensory.result,
        backlash: sensory.backlashRemaining,
        backlashRemaining: sensory.backlashRemaining,
        backlogRemaining: sensory.backlogRemaining,
        releaseTotal: sensory.releaseTotal,
        releaseRemaining: sensory.releaseRemaining,
        effectiveF: Math.max(0, Math.min(99, sensoryF() + sensory.pendingF)),
        pressureEvents: sensory.pressureEvents,
        pendingF: sensory.pendingF,
        forcedNextFail: sensory.forcedNextFail,
        buttonRates: sensory.buttonRates,
        queueLimit: outputSettings.queueLimit,
        conflictMode: outputSettings.conflictMode,
        showFailRate: !!outputSettings.sensoryShowFailRate
    };
}

function broadcastSensory() {
    broadcast({ type: 'sensory', sensory: sensorySnapshot(), ts: Date.now() });
}

function sensoryPreset() {
    if (outputSettings.sensoryFrequency === 'low') { return { W: 20000, idle: 10000 }; }
    if (outputSettings.sensoryFrequency === 'high') { return { W: 6000, idle: 3000 }; }
    return { W: 10000, idle: 5000 };
}

function sensoryStage() {
    const C = sensory.C;
    if (C <= 10) { return 1; }
    if (C <= 30) { return 5; }
    if (C < 40) { return 5; }
    if (C < 50) { return 10; }
    return 15;
}

function sensoryExp() {
    const C = sensory.C;
    if (C <= 10) { return 0; }
    if (C >= 80) { return 30; }
    const t = (C - 10) / 70;
    return 30 * (Math.exp(2 * t) - 1) / (Math.exp(2) - 1);
}

function sensoryCap() {
    if (sensory.C <= 60) { return 60; }
    if (sensory.C <= 80) { return 80; }
    if (sensory.C < 90) { return 80; }
    return 99;
}

function sensoryF() {
    return Math.min(sensoryCap(), sensoryStage() + sensoryExp() + sensory.F);
}

function releaseGapSeconds() {
    const mode = outputSettings.releaseGapMode;
    if (mode === 'random') {
        const lo = clampNumber(outputSettings.releaseGapMin, 0, 10, 0);
        const hi = clampNumber(outputSettings.releaseGapMax, 0, 10, 0);
        const min = Math.min(lo, hi);
        const max = Math.max(lo, hi);
        return clampNumber(min + Math.random() * (max - min), 0, 10, 0);
    }
    if (mode === 'manual') { return clampNumber(outputSettings.releaseGap, 0, 10, 0); }
    return 0;
}

function sensoryBoostStep() {
    if (outputSettings.sensoryBoostMode === 'random') {
        const values = [10, 20, 30, 40, 50];
        const lo = Math.min(outputSettings.sensoryBoostMin, outputSettings.sensoryBoostMax);
        const hi = Math.max(outputSettings.sensoryBoostMin, outputSettings.sensoryBoostMax);
        const pool = values.filter((v) => v >= lo && v <= hi);
        if (pool.length) { return pool[Math.floor(Math.random() * pool.length)]; }
    }
    return outputSettings.sensoryBoost;
}

function boostActions(actions) {
    const boost = sensoryBoostStep();
    return actions.map((a) => {
        const out = Object.assign({}, a);
        if (out.strength !== undefined) {
            out.strength = Math.min(200, (Number(out.strength) || 0) + boost);
        }
        if (Array.isArray(out.steps) && out.steps.length) {
            out.steps = out.steps.map((s) => Object.assign({}, s, {
                strength: Math.min(200, (Number(s && s.strength) || 0) + boost)
            }));
        }
        return out;
    });
}

function sensoryRemember(rule, actions, ctx) {
    sensory.history.push({
        rule,
        actions: actions.map((a) => Object.assign({}, a)),
        ctx
    });
}

const LEAK_WEIGHTS = {
    30: [95, 5, 0, 0, 0],
    40: [90, 7, 3, 0, 0],
    50: [80, 13, 6, 1, 0],
    60: [70, 16, 9, 4, 1],
    70: [60, 17, 12, 8, 3],
    80: [50, 16, 15, 12, 7],
    90: [40, 15, 17, 14, 14]
};

function sensoryLeakCount(C) {
    if (C < 30) { return 0; }
    const key = Math.min(90, Math.floor(C / 10) * 10);
    const weights = LEAK_WEIGHTS[key] || LEAK_WEIGHTS[90];
    const total = weights.reduce((n, x) => n + x, 0);
    let value = Math.random() * total;
    for (let i = 0; i < weights.length; i += 1) {
        value -= weights[i];
        if (value < 0) { return i; }
    }
    return weights.length - 1;
}

function sensoryTakeLeaks(rule, currentActions, ctx, C) {
    const mode = outputSettings.sensoryLeak;
    if (mode === 'off') { return []; }
    const wanted = sensoryLeakCount(C);
    if (wanted <= 0) { return []; }
    const groups = [];
    if (mode === 'pending') {
        const take = Math.min(wanted, sensory.queue.length);
        for (let i = 0; i < take; i += 1) {
            const idx = Math.floor(Math.random() * sensory.queue.length);
            const batch = sensory.queue.splice(idx, 1)[0];
            sensory.played += batch.actions.length;
            groups.push({ rule: batch.rule, actions: batch.actions, ctx: batch.ctx, pending: true });
        }
        return groups;
    }
    if (mode === 'history') {
        if (!sensory.history.length) { return []; }
        for (let i = 0; i < wanted; i += 1) {
            const batch = sensory.history[Math.floor(Math.random() * sensory.history.length)];
            groups.push({
                rule: batch.rule,
                actions: batch.actions.map((a) => Object.assign({}, a)),
                ctx: batch.ctx,
                pending: false
            });
        }
        return groups;
    }
    for (let i = 0; i < wanted; i += 1) {
        groups.push({
            rule,
            actions: currentActions.map((a) => Object.assign({}, a)),
            ctx,
            pending: false
        });
    }
    return groups;
}

function sensoryPumpLeaks() {
    sensory.leakTimer = null;
    if (sensory.leakBusy || !sensory.leakQueue.length) { return; }
    if (!sensory.active || sensory.result) {
        sensory.leakQueue = [];
        return;
    }
    const item = sensory.leakQueue.shift();
    const actions = boostActions(item.actions);
    sensory.leakBusy = true;
    const detail = actions.map((a) => {
        const ch = a.channel ? a.channel.toUpperCase() : '?';
        return ch + ' 强度' + (a.strength !== undefined ? a.strength : '-') + ' 波形' + (a.wave || a.pulse || '-');
    }).join(' / ');
    controlLog('遮断失败惩罚：' + item.rule.id + ' ' + detail);
    for (const action of actions) { deliverActions(item.rule, action, item.ctx, 'ON'); }
    scheduleSensoryDirectClear(item.rule, actions);
    const duration = batchDuration(actions);
    const wait = (Number.isFinite(duration) && duration > 0 ? duration * 1000 : 0)
        + releaseGapSeconds() * 1000 + 20;
    sensory.leakTimer = setTimeout(() => {
        sensory.leakBusy = false;
        sensoryPumpLeaks();
    }, wait);
}

function sensoryQueueLeakGroups(groups, currentDuration) {
    if (!groups.length) { return; }
    sensory.leakQueue.push(...groups);
    if (!sensory.leakBusy && !sensory.leakTimer) {
        const wait = (Number.isFinite(currentDuration) && currentDuration > 0
            ? currentDuration * 1000 : 0) + releaseGapSeconds() * 1000 + 20;
        sensory.leakTimer = setTimeout(sensoryPumpLeaks, wait);
    }
}

function sensoryQueueLeaks(rule, currentActions, ctx, currentDuration) {
    sensoryQueueLeakGroups(sensoryTakeLeaks(rule, currentActions, ctx, sensory.C), currentDuration);
}

function sensoryClearLeaks() {
    sensory.leakQueue = [];
    sensory.leakBusy = false;
    if (sensory.leakTimer) {
        clearTimeout(sensory.leakTimer);
        sensory.leakTimer = null;
    }
}

function sensoryAddC(delta) {
    sensory.C = Math.max(0, Math.min(100, sensory.C + delta));
}

function sensoryAddF(delta) {
    const cap = sensoryCap();
    if (sensory.F < cap) { sensory.F = Math.min(cap, sensory.F + delta); }
}

function sensoryPickWeighted(items) {
    const total = items.reduce((n, x) => n + x[1], 0);
    let v = Math.random() * total;
    for (const [value, weight] of items) {
        v -= weight;
        if (v < 0) { return value; }
    }
    return items[items.length - 1][0];
}

function sensoryCIncrement(streak) {
    let main;
    let tail;
    let p;
    if (streak === 0) {
        main = [[3, 1], [4, 3], [5, 6], [6, 3], [7, 1]];
        tail = [1, 2].concat(Array.from({ length: 13 }, (_, i) => i + 8));
        p = 0.90;
    } else if (streak === 1) {
        main = [[8, 1], [9, 3], [10, 6], [11, 3], [12, 1]];
        tail = Array.from({ length: 7 }, (_, i) => i + 1).concat(Array.from({ length: 8 }, (_, i) => i + 13));
        p = 0.70;
    } else {
        main = [[13, 1], [14, 3], [15, 6], [16, 3], [17, 1]];
        tail = Array.from({ length: 12 }, (_, i) => i + 1).concat(Array.from({ length: 3 }, (_, i) => i + 18));
        p = 0.50;
    }
    if (Math.random() < p) { return sensoryPickWeighted(main); }
    return sensoryPickWeighted(tail.map((x) => [x, x * x]));
}

function sensoryBonus() {
    const f = sensoryF();
    if (f >= 50) { return 1; }
    if (f >= 40) { return 2; }
    if (f >= 30) { return 3; }
    return 5;
}

function sensoryPressure(count) {
    if (!outputSettings.sensoryPressure) { return; }
    const now = Date.now();
    const preset = sensoryPreset();
    if (sensory.lastAction && now - sensory.lastAction > preset.idle) {
        sensory.window = [];
        sensory.pressureLevel = 0;
    }
    sensory.window.push(now);
    sensory.lastAction = now;
    sensory.window = sensory.window.filter((t) => t >= now - preset.W);
    const n = sensory.window.length;
    if (n < 6) { return; }
    sensory.pressureLevel = n - 5;
    const cap = Math.max(1, Math.round(sensory.difficulty * 0.10));
    const delta = Math.min(sensory.pressureLevel, cap);
    if (delta > 0) {
        sensoryAddC(delta);
        sensory.pressureEvents += 1;
    }
}

function sensoryCheckpoint() {
    const step = Math.max(1, Math.round(sensory.difficulty * 0.10));
    while (sensory.processed >= sensory.nextCheckpoint) {
        if (sensory.pressureEvents < 3) { sensoryAddC(sensoryBonus()); }
        sensory.pressureEvents = 0;
        sensory.nextCheckpoint += step;
    }
}

function sensoryReset() {
    sensoryClearLeaks();
    sensory.active = false;
    sensory.mode = 'off';
    sensory.releasing = false;
    sensory.C = 0;
    sensory.F = 0;
    sensory.streak = 0;
    sensory.processed = 0;
    sensory.played = 0;
    sensory.pressureEvents = 0;
    sensory.pressureLevel = 0;
    sensory.window = [];
    sensory.lastAction = 0;
    sensory.queue = [];
    sensory.history = [];
    sensory.leakQueue = [];
    sensory.leakBusy = false;
    if (sensory.leakTimer) { clearTimeout(sensory.leakTimer); sensory.leakTimer = null; }
    sensory.result = '';
    sensory.backlash = 0;
    sensory.backlashRemaining = 0;
    sensory.backlogRemaining = 0;
    sensory.releaseTotal = 0;
    sensory.releaseRemaining = 0;
    sensory.pendingF = 0;
    sensory.forcedNextFail = false;
    sensory.buttonCounts = { provoke: 0, endure: 0 };
    sensory.buttonRates = { provoke: 0, endure: 0 };
    sensory.nextCheckpoint = 0;
}

function sensoryStart(mode) {
    if (!['normal', 'complete'].includes(mode)) { return false; }
    if (sensory.active) { sensoryAbort(true); }
    sensoryReset();
    sensory.active = true;
    sensory.mode = mode;
    sensory.difficulty = outputSettings.sensoryDifficulty;
    sensory.nextCheckpoint = Math.max(1, Math.round(sensory.difficulty * 0.10));
    sensory.savedConflict = outputSettings.conflictMode;
    sensory.savedQueueLimit = outputSettings.queueLimit;
    outputSettings.conflictMode = 'queue';
    outputSettings.queueLimit = sensory.difficulty;
    clearTransportState();
    transport.state = 'play';
    controlLog('感官遮断：' + (mode === 'normal' ? '普通遮断' : '完全遮断') + '，难度 ' + sensory.difficulty);
    broadcastSensory();
    broadcastTransport();
    return true;
}

function sensoryAbort(silent) {
    const wasActive = sensory.active;
    const savedConflict = sensory.savedConflict;
    const savedQueueLimit = sensory.savedQueueLimit;
    clearTransportState();
    stopTransportOutput();
    sensoryReset();
    outputSettings.sensoryMode = 'off';
    outputSettings.conflictMode = savedConflict || 'skip';
    outputSettings.queueLimit = savedQueueLimit || 20;
    profile.output = Object.assign({}, profile.output, {
        sensoryMode: 'off',
        conflictMode: outputSettings.conflictMode,
        queueLimit: outputSettings.queueLimit
    });    if (!silent && wasActive) { controlLog('感官遮断已中止'); }
    persistOutputSettings();
    broadcastSensory();
    broadcastTransport();
}

function sensoryFinishRelease() {
    if (!sensory.releasing) { return; }
    if (sensory.releaseRemaining > 0 || sensory.backlogRemaining > 0 || sensory.backlashRemaining > 0 || transport.current || transport.queue.length || transport.gapTimer) { return; }
    sensory.releasing = false;
    outputSettings.conflictMode = sensory.savedConflict || 'skip';
    outputSettings.queueLimit = sensory.savedQueueLimit || 20;
    persistOutputSettings();
    broadcastSensory();
    broadcastTransport();
}

function sensoryCollapse() {
    sensoryClearLeaks();
    const pending = sensory.queue.splice(0);
    sensory.releaseTotal = pending.reduce((n, b) => n + b.actions.length, 0);
    sensory.releaseRemaining = sensory.releaseTotal;
    sensory.result = 'lost';
    sensory.active = false;
    sensory.backlash = 0;
    sensory.backlashRemaining = Math.max(0, sensory.difficulty - sensory.processed);
    sensory.backlogRemaining = 0;
    sensory.releasing = sensory.releaseTotal > 0 || sensory.backlashRemaining > 0;
    outputSettings.sensoryMode = 'off';
    outputSettings.conflictMode = 'queue';
    outputSettings.queueLimit = sensory.difficulty;
    transport.state = 'play';
    transport.current = null;
    clearGapTimer();
    transport.queue = [];
    for (const batch of pending) {
        const actions = boostActions(batch.actions);
        transport.queue.push({
            rule: batch.rule,
            actions,
            ctx: batch.ctx,
            releasePending: false,
            sensoryRelease: true
        });
    }
    controlLog('感官遮断崩溃');
    broadcastSensory();
    broadcastTransport();
    processPairedQueue();
    sensoryFinishRelease();
}

function sensoryWin() {
    sensoryClearLeaks();
    sensory.result = 'win';
    sensory.active = false;
    outputSettings.sensoryMode = 'off';
    outputSettings.conflictMode = sensory.savedConflict || 'skip';
    outputSettings.queueLimit = sensory.savedQueueLimit || 20;
    persistOutputSettings();
    controlLog('你坚持到了最后！');
    broadcastSensory();
}

function scheduleSensoryDirectClear(rule, actions) {
    const duration = batchDuration(actions);
    if (!Number.isFinite(duration) || duration <= 0) { return; }
    setTimeout(() => {
        for (const ch of batchChannels(actions)) {
            if (channelOwner[ch] === rule.id) { delete channelOwner[ch]; }
            broadcastEndedChannel(ch);
        }
    }, duration * 1000 + 20);
}

function sensoryTrigger(rule, action, ctx) {
    const actions = actionList(action);
    if (!actions.length) { return; }
    const count = actions.length;
    sensory.processed += count;
    const forced = sensory.forcedNextFail;
    sensory.forcedNextFail = false;
    const p = Math.max(0, Math.min(99, sensoryF() + sensory.pendingF));
    sensory.pendingF = 0;
    const fail = forced || Math.random() * 100 < p;
    if (fail) {
        sensory.streak += 1;
        sensoryAddF(Math.min(5, sensory.streak));
        sensoryAddC(sensoryCIncrement(sensory.streak - 1));
        const currentDuration = batchDuration(actions);
        const boosted = boostActions(actions);
        deliverActions(rule, boosted, ctx, 'ON');
        sensory.played += count;
        scheduleSensoryDirectClear(rule, boosted);
        const leakGroups = sensoryTakeLeaks(rule, actions, ctx, sensory.C);
        if (leakGroups.length) { controlLog('遮断失败触发惩罚：' + leakGroups.length + ' 组'); }
        sensoryRemember(rule, actions, ctx);
        sensoryQueueLeakGroups(leakGroups, currentDuration);
    } else {
        sensory.streak = 0;
        const stored = actions.map((a) => {
            const out = Object.assign({}, a);
            const reduce = Math.max(0, Number(outputSettings.sensoryReduce) || 0);
            if (sensory.mode === 'normal') {
                if (out.strength !== undefined) {
                    out.strength = Math.max(0, Number(out.strength) - reduce);
                }
                if (Array.isArray(out.steps) && out.steps.length) {
                    out.steps = out.steps.map((s) => Object.assign({}, s, {
                        strength: Math.max(0, (Number(s && s.strength) || 0) - reduce)
                    }));
                }
            }
            return out;
        });
        if (sensory.mode === 'normal') {
            deliverActions(rule, stored, ctx, 'ON');
            sensory.played += count;
            scheduleSensoryDirectClear(rule, stored);
            sensoryRemember(rule, stored, ctx);
        } else {
            sensory.queue.push({ rule, actions: stored, ctx });
        }
    }
    for (let i = 0; i < 2; i += 1) { sensoryPressure(2); }
    sensoryCheckpoint();
    if (sensory.C >= 100) { sensoryCollapse(); return; }
    if (sensory.processed >= sensory.difficulty) { sensoryWin(); return; }
    broadcastSensory();
}

function sensoryButton(which) {
    if (!sensory.active || sensory.result) { return; }
    const counts = sensory.buttonCounts;
    const rates = sensory.buttonRates;
    const isProvoke = which === 'provoke';
    counts[which] += 1;
    const n = counts[which];
    let failRate;
    if (n <= 2) {
        failRate = 0;
    } else if (n === 3) {
        rates[which] = 50;
        failRate = 50;
    } else {
        failRate = rates[which] || 50;
    }
    const failed = Math.random() * 100 < failRate;
    if (isProvoke) {
        if (failed) {
            sensoryAddC(10);
            sensory.pendingF += 10;
            controlLog('真是毫无挑战呢~ 受到你的挑衅，机魂大怒，遮断崩溃进度 +10，下次遮断失败率提升。');
        } else {
            sensoryAddC(5);
            if (n >= 3) { rates[which] = Math.min(95, failRate + 10); }
            controlLog('真是毫无挑战呢~ 遮断崩溃进度 +5');
        }
    } else if (failed) {
        sensory.forcedNextFail = true;
        controlLog('怎么回事？按键好像失灵了？！');
    } else {
        const delta = n <= 2 ? -10 : -5;
        sensoryAddC(delta);
        if (n >= 3) {
            sensory.pendingF -= 15;
            rates[which] = Math.min(95, failRate + 10);
        }
        controlLog('设法再坚持会！ 遮断崩溃进度 ' + (delta > 0 ? '+' : '') + delta);
    }
    if (sensory.C >= 100) { sensoryCollapse(); return; }
    broadcastSensory();
}


function normalizeConflictMode(value) {
    return ['skip', 'queue', 'preempt', 'split'].includes(value) ? value : 'skip';
}

function normalizeQueueLimit(value) {
    const n = Number(value);
    return [10, 20, 30, 50, 100, 200].includes(n) ? n : 20;
}

function normalizeSensoryMode(value) {
    return ['off', 'normal', 'complete'].includes(value) ? value : 'off';
}

function normalizeSensoryDifficulty(value) {
    const n = Number(value);
    return [50, 100, 200].includes(n) ? n : 100;
}

function normalizeSensoryFrequency(value) {
    return ['low', 'mid', 'high'].includes(value) ? value : 'mid';
}

function applyOutputSettings(o) {
    const src = o || {};
    outputSettings.playbackMode = src.playbackMode === 'realtime' ? 'realtime' : 'hold';
    outputSettings.conflictMode = normalizeConflictMode(src.conflictMode);
    outputSettings.queueLimit = normalizeQueueLimit(src.queueLimit);
    outputSettings.releaseGapMode = ['zero', 'manual', 'random'].includes(src.releaseGapMode) ? src.releaseGapMode : 'zero';
    outputSettings.releaseGap = clampNumber(src.releaseGap, 0, 10, 0);
    outputSettings.releaseGapMin = clampNumber(src.releaseGapMin, 0, 10, 0);
    outputSettings.releaseGapMax = clampNumber(src.releaseGapMax, 0, 10, 1);
    outputSettings.sensoryMode = normalizeSensoryMode(src.sensoryMode);
    outputSettings.sensoryDifficulty = normalizeSensoryDifficulty(src.sensoryDifficulty);
    outputSettings.sensoryPressure = !!src.sensoryPressure;
    outputSettings.sensoryFrequency = normalizeSensoryFrequency(src.sensoryFrequency);
    outputSettings.sensoryReduce = Number.isFinite(Number(src.sensoryReduce))
        ? Math.max(0, Math.min(200, Number(src.sensoryReduce)))
        : 10;
    outputSettings.sensoryShowFailRate = !!src.sensoryShowFailRate;
    outputSettings.sensoryLeak = ['off', 'pending', 'current', 'history'].includes(src.sensoryLeak) ? src.sensoryLeak : 'off';
    outputSettings.sensoryBoostMode = src.sensoryBoostMode === 'random' ? 'random' : 'fixed';
    outputSettings.sensoryBoost = [10, 20, 30, 40, 50].includes(Number(src.sensoryBoost)) ? Number(src.sensoryBoost) : 10;
    outputSettings.sensoryBoostMin = [10, 20, 30, 40, 50].includes(Number(src.sensoryBoostMin)) ? Number(src.sensoryBoostMin) : 10;
    outputSettings.sensoryBoostMax = [10, 20, 30, 40, 50].includes(Number(src.sensoryBoostMax)) ? Number(src.sensoryBoostMax) : 50;
    outputSettings.maxStrengthA = Number.isFinite(Number(src.maxStrengthA))
        ? Math.max(0, Math.min(200, Math.round(Number(src.maxStrengthA))))
        : 200;
    outputSettings.maxStrengthB = Number.isFinite(Number(src.maxStrengthB))
        ? Math.max(0, Math.min(200, Math.round(Number(src.maxStrengthB))))
        : 200;
}

function persistOutputSettings() {
    const proj = store.activeProject();
    const scene = store.activeScene(proj);
    if (!proj || !scene) { return; }
    store.setOutput(proj.id, scene.id, {
        mode: outputSettings.mode,
        playbackMode: outputSettings.playbackMode,
        conflictMode: outputSettings.conflictMode,
        queueLimit: outputSettings.queueLimit,
        releaseGapMode: outputSettings.releaseGapMode,
        releaseGap: outputSettings.releaseGap,
        releaseGapMin: outputSettings.releaseGapMin,
        releaseGapMax: outputSettings.releaseGapMax,
        sensoryMode: outputSettings.sensoryMode,
        sensoryDifficulty: outputSettings.sensoryDifficulty,
        sensoryPressure: outputSettings.sensoryPressure,
        sensoryFrequency: outputSettings.sensoryFrequency,
        sensoryReduce: outputSettings.sensoryReduce,
        sensoryShowFailRate: outputSettings.sensoryShowFailRate,
        sensoryLeak: outputSettings.sensoryLeak,
        sensoryBoostMode: outputSettings.sensoryBoostMode,
        sensoryBoost: outputSettings.sensoryBoost,
        sensoryBoostMin: outputSettings.sensoryBoostMin,
        sensoryBoostMax: outputSettings.sensoryBoostMax,
        maxStrengthA: outputSettings.maxStrengthA,
        maxStrengthB: outputSettings.maxStrengthB
    });
    store.save();
}

function logOutput() {
    return {
        name: 'log',
        apply(rule, action, ctx, edge) {
            const ch = action.channel ? action.channel.toUpperCase() : '?';
            const parts = [];
            if (action.strength !== undefined) { parts.push(`强度=${action.strength}`); }
            if (action.pulse) { parts.push(`波形=${action.pulse}`); }
            if (action.seconds) { parts.push(`时长=${action.seconds}s`); }
            if (action.label) { parts.push(`标签=${action.label}`); }
            console.log(`[${edge}] ${rule.id}  通道${ch}  ${parts.join('  ')}`);
        }
    };
}

function httpOutput(url) {
    return {
        name: 'http',
        apply(rule, action, ctx, edge) {
            const body = JSON.stringify({
                rule: rule.id, edge, action,
                state: { vars: state.vars, switches: state.switches, mapId: state.mapId, actor: state.actor },
                ts: Date.now()
            });
            fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
                .catch((e) => console.error('[http] ' + e.message));
        }
    };
}

// ---------------------------------------------------------------------------
// 触发
// ---------------------------------------------------------------------------
let evalTimer = null;

function scheduleEval() {
    if (evalTimer) { return; }
    evalTimer = setTimeout(() => {
        evalTimer = null;
        evaluateAll();
    }, 30);
}

function evaluateAll() {
    if (transport.state === 'stop') { return; }
    const context = vm.createContext(buildContext());
    for (const rule of rules) {
        if (!rule.enabled) {
            if (rule.active) {
                rule.active = false;
                fire(rule, rule.release || [], null, 'OFF');
            }
            continue;
        }
        const result = evalRule(rule, context);
        const now = Date.now();
        if (rule.mode === 'repeat') {
            if (result) {
                if (!rule.active || now - rule.lastFire >= rule.repeatMs) {
                    rule.active = true;
                    rule.lastFire = now;
                    fire(rule, rule.action, null, 'ON');
                }
            } else if (rule.active) {
                rule.active = false;
                fire(rule, rule.release || [], null, 'OFF');
            }
            continue;
        }
        if (result && !rule.active) {
            if (now - rule.lastFire >= rule.cooldownMs) {
                rule.lastFire = now;
                fire(rule, rule.action, null, 'ON');
                rule.active = true;
            }
        } else if (!result && rule.active) {
            rule.active = false;
            fire(rule, rule.release || [], null, 'OFF');
        }
    }
}

function ruleActions(rule) {
    return Array.isArray(rule.action) ? rule.action : [rule.action];
}

// repeat 规则需要独立时钟，不能只依赖游戏事件
setInterval(() => {
    if (rules.some((r) => r.enabled && r.mode === 'repeat')) { scheduleEval(); }
}, 200).unref();

// 当一条规则释放通道时，如果还有别的规则在占用同一通道，恢复其中强度最高的那条
function findFallback(ch, exclude) {
    let best = null;
    for (const r of rules) {
        if (r === exclude || !r.active) { continue; }
        for (const a of ruleActions(r)) {
            if (a && a.channel && String(a.channel).toUpperCase() === ch && num(a.strength) > 0) {
                if (!best || num(a.strength) > num(best.action.strength)) {
                    best = { rule: r, action: a };
                }
            }
        }
    }
    return best;
}

function actionList(action) {
    return (Array.isArray(action) ? action : [action])
        .filter((a) => a && a.enabled !== false && a.channel);
}

function actionChannel(a) {
    return a && a.channel ? String(a.channel).toUpperCase() : '';
}

function actionDuration(a) {
    if (Array.isArray(a.steps) && a.steps.length) {
        const loop = Math.max(0, num(a.loop));
        if (loop === 0) { return Infinity; }
        const total = a.steps.reduce((sum, step) => sum + Math.max(0.1, num(step && step.seconds) || 0.1), 0);
        return total * loop;
    }
    const seconds = Math.max(0, num(a.seconds));
    return seconds > 0 ? seconds : Infinity;
}

function batchDuration(actions) {
    let max = 0;
    for (const a of actions) {
        const d = actionDuration(a);
        if (d === Infinity) { return Infinity; }
        max = Math.max(max, d);
    }
    return max;
}

function batchChannels(actions) {
    const out = [];
    for (const a of actions) {
        const ch = actionChannel(a);
        if (ch && out.indexOf(ch) < 0) { out.push(ch); }
    }
    return out;
}

function controlLog(text) {
    const line = '[控制] ' + text;
    console.log(line);
    broadcast({ type: 'log', text: line, ts: Date.now() });
}

function queueCount() {
    let count = transport.splitQueues.A.length + transport.splitQueues.B.length;
    for (const batch of transport.queue) { count += batch.actions.length; }
    if (transport.paused) { count += batchChannels(transport.paused.actions).length; }
    return count;
}

function transportSnapshot() {
    return {
        state: transport.state,
        playbackMode: outputSettings.playbackMode,
        conflictMode: outputSettings.conflictMode,
        queueLimit: outputSettings.queueLimit,
        releaseGapMode: outputSettings.releaseGapMode,
        releaseGap: outputSettings.releaseGap,
        releaseGapMin: outputSettings.releaseGapMin,
        releaseGapMax: outputSettings.releaseGapMax,
        maxStrengthA: outputSettings.maxStrengthA,
        maxStrengthB: outputSettings.maxStrengthB,
        queueLength: queueCount(),
        current: transport.current ? transport.current.rule.id : '',
        paused: transport.paused ? transport.paused.rule.id : ''
    };
}

function broadcastTransport() {
    broadcast({ type: 'transport', transport: transportSnapshot(), ts: Date.now() });
}

function broadcastEndedChannel(ch) {
    if (channelOwner[ch]) { return; }
    broadcast({ type: 'channel', channel: ch, strength: 0, wave: '', ts: Date.now() });
}

function clearTransportTimer() {
    if (transport.currentTimer) {
        clearTimeout(transport.currentTimer);
        transport.currentTimer = null;
    }
}

function clearGapTimer() {
    if (transport.gapTimer) {
        clearTimeout(transport.gapTimer);
        transport.gapTimer = null;
    }
}

function clearSplitTimers() {
    for (const ch of ['A', 'B']) {
        if (transport.splitTimer[ch]) {
            clearTimeout(transport.splitTimer[ch]);
            transport.splitTimer[ch] = null;
        }
    }
}

function stopTransportOutput() {
    clearTransportTimer();
    clearSplitTimers();
    try { device.stopAll(); } catch (e) { /* ignore */ }
    for (const ch of Object.keys(channelOwner)) { delete channelOwner[ch]; }
}

function clearTransportState() {
    stopTransportOutput();
    clearGapTimer();
    transport.current = null;
    transport.paused = null;
    transport.queue = [];
    transport.splitCurrent = { A: null, B: null };
    transport.splitQueues = { A: [], B: [] };
}

function finishPaired() {
    const batch = transport.current;
    if (!batch) { return; }
    transport.currentTimer = null;
    transport.current = null;
    if (batch.sensoryRelease) {
        sensory.releaseRemaining = Math.max(0, sensory.releaseRemaining - batch.actions.length);
        broadcastSensory();
    }
    if (batch.sensoryBacklash) {
        sensory.backlogRemaining = Math.max(0, sensory.backlogRemaining - batch.actions.length);
        broadcastSensory();
    }
    for (const ch of batchChannels(batch.actions)) {
        if (channelOwner[ch] === batch.rule.id) { delete channelOwner[ch]; }
    }
    if (batch.releasePending && batch.rule.release) {
        deliverActions(batch.rule, batch.rule.release, batch.ctx, 'OFF');
    }
    for (const ch of batchChannels(batch.actions)) { broadcastEndedChannel(ch); }
    broadcastTransport();
    if (transport.state === 'play' && outputSettings.conflictMode === 'queue' && transport.queue.length) {
        const gap = releaseGapSeconds();
        if (gap > 0) {
            transport.gapTimer = setTimeout(() => {
                transport.gapTimer = null;
                processPairedQueue();
            }, gap * 1000);
        } else {
            processPairedQueue();
        }
    } else {
        processPairedQueue();
    }
    sensoryFinishRelease();
}

function dispatchPaired(batch) {
    transport.current = batch;
    for (const a of batch.actions) {
        deliverActions(batch.rule, a, batch.ctx, 'ON');
    }
    if (batch.sensoryRelease || batch.sensoryBacklash) {
        sensory.played += batch.actions.length;
        broadcastSensory();
    }
    broadcastTransport();
    const duration = batchDuration(batch.actions);
    if (duration !== Infinity && duration > 0) {
        transport.currentTimer = setTimeout(finishPaired, duration * 1000 + 20);
    }
}

function processPairedQueue() {
    if (transport.state !== 'play' || transport.current || transport.gapTimer) { return; }
    const next = transport.queue.shift();
    if (next) { dispatchPaired(next); }
}

function enqueuePaired(rule, action, ctx) {
    const actions = actionList(action);
    if (!actions.length) { return; }
    if (transport.state === 'stop') { return; }
    const batch = { rule, actions, ctx, releasePending: false };
    if (transport.state === 'pause') {
        if (outputSettings.conflictMode === 'split') {
            enqueueSplit(batch, true);
            return;
        }
        if (queueCount() + batch.actions.length > outputSettings.queueLimit) {
            controlLog('队列已满，跳过 ' + rule.id);
            return;
        }
        transport.queue.push(batch);
        controlLog('暂停中，已加入播放队列：' + rule.id);
        broadcastTransport();
        return;
    }
    const mode = outputSettings.conflictMode;
    const busy = !!transport.current;
    if (mode === 'split') {
        enqueueSplit(batch);
        return;
    }
    if (busy && mode === 'skip') {
        controlLog('忙，跳过 ' + rule.id);
        return;
    }
    if (busy && mode === 'preempt') {
        clearTransportTimer();
        clearGapTimer();
        transport.current = null;
        stopTransportOutput();
        transport.queue.unshift(batch);
        processPairedQueue();
        return;
    }
    if (busy || transport.queue.length) {
        if (queueCount() + batch.actions.length > outputSettings.queueLimit) {
            controlLog('队列已满，跳过 ' + rule.id);
            return;
        }
        transport.queue.push(batch);
        controlLog('已加入播放队列：' + rule.id);
        if (!transport.current) { processPairedQueue(); }
        broadcastTransport();
        return;
    }
    dispatchPaired(batch);
}

function finishSplit(ch) {
    const batch = transport.splitCurrent[ch];
    if (!batch) { return; }
    transport.splitTimer[ch] = null;
    transport.splitCurrent[ch] = null;
    if (channelOwner[ch] === batch.rule.id) { delete channelOwner[ch]; }
    if (batch.releasePending && batch.rule.release) {
        const rel = actionList(batch.rule.release).filter((a) => actionChannel(a) === ch);
        if (rel.length) { deliverActions(batch.rule, rel, batch.ctx, 'OFF'); }
    }
    broadcastEndedChannel(ch);
    broadcastTransport();
    processSplitQueue(ch);
}

function dispatchSplit(ch, batch) {
    transport.splitCurrent[ch] = batch;
    deliverActions(batch.rule, batch.action, batch.ctx, 'ON');
    broadcastTransport();
    const duration = actionDuration(batch.action);
    if (duration !== Infinity && duration > 0) {
        transport.splitTimer[ch] = setTimeout(() => finishSplit(ch), duration * 1000 + 20);
    }
}

function processSplitQueue(ch) {
    if (transport.state !== 'play' || transport.splitCurrent[ch]) { return; }
    const next = transport.splitQueues[ch].shift();
    if (next) { dispatchSplit(ch, next); }
}

function enqueueSplit(batch, queueOnly) {
    let queued = false;
    for (const action of batch.actions) {
        const ch = actionChannel(action);
        if (!ch) { continue; }
        const item = { rule: batch.rule, action, ctx: batch.ctx, releasePending: false };
        if (transport.splitCurrent[ch] || queueOnly) {
            if (queueCount() + 1 > outputSettings.queueLimit) {
                controlLog('队列已满，跳过 ' + batch.rule.id);
                continue;
            }
            transport.splitQueues[ch].push(item);
            queued = true;
        } else {
            dispatchSplit(ch, item);
        }
    }
    if (queued) {
        controlLog((queueOnly ? '暂停中，已加入分开队列：' : '已加入分开队列：') + batch.rule.id);
        broadcastTransport();
    }
}

function channelMaxStrength(ch) {
    const key = String(ch || '').toUpperCase();
    const val = key === 'B' ? outputSettings.maxStrengthB : outputSettings.maxStrengthA;
    return Number.isFinite(Number(val)) ? Math.max(0, Math.min(200, Math.round(Number(val)))) : 200;
}

function deliverActions(rule, action, ctx, edge) {
    const actions = Array.isArray(action) ? action : [action];
    for (const raw of actions) {
        if (!raw || raw.enabled === false) { continue; }
        const a = Object.assign({}, raw);
        const cap = channelMaxStrength(a.channel);
        if (a.strength !== undefined) {
            a.strength = Math.max(0, Math.min(cap, num(a.strength)));
        }
        if (Array.isArray(a.steps) && a.steps.length) {
            a.steps = a.steps.map((s) => Object.assign({}, s, {
                strength: Math.max(0, Math.min(cap, num(s && s.strength)))
            }));
        }
        if (waves.isRandom(a.wave)) { a.wave = waves.pickRandomName(); }
        if (a.channel) {
            const ch = String(a.channel).toUpperCase();
            if (edge === 'ON') {
                channelOwner[ch] = rule.id;
            } else if (edge === 'OFF') {
                if (channelOwner[ch] && channelOwner[ch] !== rule.id) { continue; }
                const fallback = findFallback(ch, rule);
                if (fallback) {
                    const fbCap = channelMaxStrength(ch);
                    const fbAction = Object.assign({}, fallback.action);
                    if (fbAction.strength !== undefined) {
                        fbAction.strength = Math.max(0, Math.min(fbCap, num(fbAction.strength)));
                    }
                    channelOwner[ch] = fallback.rule.id;
                    for (const out of outputs) { out.apply(fallback.rule, fbAction, ctx, 'ON'); }
                    continue;
                }
                delete channelOwner[ch];
            }
        }
        for (const out of outputs) { out.apply(rule, a, ctx, edge); }
        if (outputSettings.mode === 'device') {
            device.applyAction(a, edge, rule.id);
            broadcast({ type: 'device', device: device.status(), ts: Date.now() });
        }
        broadcast({ type: 'action', rule: rule.id, edge: edge, action: a, ts: Date.now() });
    }
}

function handleRuleOff(rule, ctx) {
    // 已经进入播放队列的触发是一次独立任务，不因为之后的文本条件消失而取消。
    if (transport.paused && transport.paused.rule === rule) {
        if (outputSettings.playbackMode === 'realtime') { transport.paused = null; }
    }
    if (transport.current && transport.current.rule === rule) {
        if (outputSettings.playbackMode === 'realtime') {
            const batch = transport.current;
            clearTransportTimer();
            transport.current = null;
            stopTransportOutput();
            deliverActions(rule, rule.release || [], ctx, 'OFF');
            processPairedQueue();
        } else {
            transport.current.releasePending = true;
        }
        return;
    }
    for (const ch of ['A', 'B']) {
        const cur = transport.splitCurrent[ch];
        if (!cur || cur.rule !== rule) { continue; }
        if (outputSettings.playbackMode === 'realtime') {
            if (transport.splitTimer[ch]) { clearTimeout(transport.splitTimer[ch]); transport.splitTimer[ch] = null; }
            transport.splitCurrent[ch] = null;
            const rel = actionList(rule.release || []).filter((a) => actionChannel(a) === ch);
            if (rel.length) { deliverActions(rule, rel, ctx, 'OFF'); }
            processSplitQueue(ch);
        } else {
            cur.releasePending = true;
        }
        return;
    }
    if (!transport.paused) {
        deliverActions(rule, rule.release || [], ctx, 'OFF');
    }
}

function fire(rule, action, ctx, edge) {
    if (edge === 'OFF') {
        if (sensory.active || sensory.backlash > 0) { return; }
        handleRuleOff(rule, ctx);
        return;
    }
    if (sensory.result === 'lost' && (sensory.releasing || sensory.backlashRemaining > 0)) {
        if (sensory.backlashRemaining <= 0) { return; }
        const actions = actionList(action);
        if (!actions.length) { return; }
        const allowed = Math.min(actions.length, sensory.backlashRemaining);
        const boosted = boostActions(actions.slice(0, allowed));
        sensory.backlashRemaining -= allowed;
        sensory.backlogRemaining += allowed;
        transport.queue.push({
            rule,
            actions: boosted,
            ctx,
            releasePending: false,
            sensoryBacklash: true
        });
        broadcastSensory();
        broadcastTransport();
        processPairedQueue();
        return;
    }
    if (sensory.active && !sensory.result) {
        sensoryTrigger(rule, action, ctx);
        return;
    }
    enqueuePaired(rule, action, ctx);
}

function setTransport(action) {
    if (action === 'play') {
        if (sensory.result === 'win' && sensory.queue.length) {
            const pending = sensory.queue.splice(0);
            sensory.result = '';
            for (const batch of pending) { enqueuePaired(batch.rule, batch.actions, batch.ctx); }
            broadcastSensory();
        }
        if (transport.state === 'play') { return; }
        transport.state = 'play';
        controlLog('播放');
        if (transport.paused) {
            const batch = transport.paused;
            transport.paused = null;
            dispatchPaired(batch);
        } else {
            for (const ch of ['A', 'B']) {
                const cur = transport.splitCurrent[ch];
                if (cur) {
                    transport.splitCurrent[ch] = null;
                    dispatchSplit(ch, cur);
                }
            }
            processPairedQueue();
        }
        return;
    }
    if (action === 'pause') {
        if (transport.state === 'pause') { return; }
        transport.state = 'pause';
        clearGapTimer();
        transport.paused = transport.current;
        transport.current = null;
        stopTransportOutput();
        controlLog('暂停');
        return;
    }
    if (action === 'stop') {
        transport.state = 'stop';
        clearTransportState();
        for (const r of rules) { r.active = false; }
        if (sensory.active || sensory.result || sensory.backlash) { sensoryAbort(true); }
        controlLog('停止，已清空队列');
    }
}

// ---------------------------------------------------------------------------
// 事件处理
// ---------------------------------------------------------------------------
function handle(obj) {
    state.events++;
    let changed = false;

    switch (obj.t) {
        case 'hello':
            console.log(`[连接] ${obj.game}  ${obj.engine} ${obj.version}  map=${obj.mapId}`);
            state.mapId = obj.mapId || state.mapId;
            if (Array.isArray(obj.actors)) { state.actors = obj.actors; }
            break;

        case 'palette':
            if (Array.isArray(obj.colors)) {
                state.palette = obj.colors.slice(0, 32);
                changed = true;
            }
            break;

        case 'unity': {
            const kind = String(obj.kind || '').toUpperCase();
            const text = String(obj.text || '');
            if (!text) { break; }
            state.unityAt = Date.now();
            if (kind === 'NAME') {
                state.unityName = text;
                state.messageSpeaker = text;
                changed = true;
            } else if (kind === 'DIALOGUE') {
                if (text !== state.unityText) { state.unityChoices = []; }
                state.unityText = text;
                state.messageRaw = text;
                state.message = expandText(text);
                state.messageSpeaker = state.unityName || '';
                changed = true;
            } else if (kind === 'CHOICE') {
                if (state.unityChoices.indexOf(text) < 0) { state.unityChoices.push(text); }
                changed = true;
            }
            if (VERBOSE) { console.log(`  unity ${kind}: ${text}`); }
            break;
        }

        case 'var': {
            const id = Number(obj.id);
            state.vars[id] = obj.value;
            if (obj.name) { learnCatalog('var', obj.name, id); }
            changed = true;
            if (VERBOSE) { console.log(`  var ${id} ${varById.get(id) || obj.name || ''} = ${obj.value}`); }
            break;
        }

        case 'switch': {
            const id = Number(obj.id);
            state.switches[id] = !!obj.value;
            if (obj.name) { learnCatalog('switch', obj.name, id); }
            changed = true;
            if (VERBOSE) { console.log(`  switch ${id} ${swById.get(id) || obj.name || ''} = ${obj.value}`); }
            break;
        }

        case 'map':
            state.mapId = obj.id;
            state.mapName = obj.name || '';
            changed = true;
            console.log(`[地图] ${obj.id} ${obj.name}`);
            break;

        case 'snapshot':
            state.mapId = obj.mapId || state.mapId;
            state.mapName = obj.map || state.mapName;
            state.actor = obj.actor || state.actor;
            if (Array.isArray(obj.party)) { state.party = obj.party; }
            if (obj.vars) {
                for (const [id, value] of Object.entries(obj.vars)) { state.vars[Number(id)] = value; }
            }
            if (obj.varNames) {
                for (const [id, name] of Object.entries(obj.varNames)) { learnCatalog('var', name, Number(id)); }
            }
            if (obj.switches) {
                for (const [id, value] of Object.entries(obj.switches)) { state.switches[Number(id)] = !!value; }
            }
            if (obj.switchNames) {
                for (const [id, name] of Object.entries(obj.switchNames)) { learnCatalog('switch', name, Number(id)); }
            }
            changed = true;
            break;

        case 'battlelog': {
            const now = Date.now();
            const text = String(obj.text || '');
            if (text === state.battlelogRaw && now - state.lastBattlelogAt < 100) { break; }
            state.battlelogRaw = text;
            state.battlelog = expandText(text);
            state.lastBattlelogAt = now;
            changed = true;
            if (VERBOSE) { console.log(`  battlelog: ${state.battlelog}`); }
            break;
        }

        case 'ticker_meta': {
            state.tickerId = obj.id || '';
            state.tickerKind = obj.kind || '';
            state.tickerPattern = obj.pattern || '';
            state.tickerActor = Number(obj.actorId || 0);
            state.tickerMetaAt = Date.now();
            changed = true;
            if (VERBOSE) { console.log(`  ticker_meta: ${state.tickerKind}/${state.tickerId}/${state.tickerPattern}`); }
            break;
        }

        case 'ticker': {
            const now = Date.now();
            if (Array.isArray(obj.tickerVars)) {
                for (const tv of obj.tickerVars) {
                    const id = Number(tv && tv.id);
                    if (Number.isFinite(id)) {
                        state.vars[id] = tv.value;
                        if (tv.name) { learnCatalog('var', tv.name, id); }
                    }
                }
            }
            if (obj.text === state.tickerRaw && now - state.lastTickerAt < 200) { break; }
            const tickerText = obj.displayText || obj.text || '';
            if (tickerText === state.tickerRaw && now - state.lastTickerAt < 200) { break; }
            if (now - state.tickerMetaAt > 150) {
                state.tickerId = '';
                state.tickerKind = '';
                state.tickerPattern = '';
                state.tickerActor = 0;
            }
            state.tickerRaw = tickerText;
            state.ticker = expandText(state.tickerRaw);
            state.lastTickerAt = now;
            changed = true;
            if (VERBOSE) { console.log(`  ticker[${state.tickerId || '-'}]: ${state.ticker}`); }
            break;
        }

        case 'message': {
            const now = Date.now();
            if (obj.text === state.messageRaw && now - state.lastMessageAt < 300) { break; }
            const parsed = splitNameBox(obj.text || '');
            state.messageRaw = parsed.text;
            state.message = expandText(parsed.text);
            state.messageSpeaker = parsed.speaker || obj.speaker || '';
            state.messageMapId = Number(obj.mapId || state.mapId || 0);
            state.messageEventId = Number(obj.eventId || 0);
            state.messageEventName = obj.eventName || '';
            state.lastMessageAt = now;
            changed = true;
            // 给界面的事件也去掉名字框、补上 speaker
            obj.text = parsed.text;
            obj.speaker = state.messageSpeaker;
            if (VERBOSE) { console.log(`  message[${obj.phase}] (${state.messageSpeaker || '-'} / ${state.messageEventName || state.messageEventId}): ${state.message}`); }
            break;
        }

        case 'message_end': {
            state.message = '';
            state.messageRaw = '';
            state.messageSpeaker = '';
            state.messageEventId = 0;
            state.messageEventName = '';
            changed = true;
            if (VERBOSE) { console.log('  message_end'); }
            break;
        }

        default:
            break;
    }

    if (changed) {
        // 滚动播报 / 战斗日志可能在同一批 socket 数据里连续到达多条。
        // 逐条立即评估，避免后一条覆盖前者，导致规则只看到最后一条。
        if (obj.t === 'ticker' || obj.t === 'battlelog') {
            if (evalTimer) { clearTimeout(evalTimer); evalTimer = null; }
            evaluateAll();
        } else {
            scheduleEval();
        }
    }
    if (obj.t === 'unity') { obj.speaker = state.messageSpeaker; }
    if (BROADCAST_TYPES.has(obj.t)) { broadcast({ type: 'event', event: obj }); }
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
console.log(`DGRMHook bridge`);
{
    const p = store.activeProject();
    const s = store.activeScene(p);
    console.log(`项目: ${p ? p.name : '-'}  (${p && p.gameDir ? p.gameDir : '未选择游戏'})`);
    console.log(`场景: ${s ? s.name : '-'}`);
}
console.log(`信号: ${[...varByName.keys()].join(', ') || '(无变量)'} | 开关: ${[...swByName.keys()].join(', ') || '(无)'}`);
console.log(`规则: ${rules.length} 条`);
for (const r of rules) { console.log(`  - ${r.id}: ${r.when}`); }

outputs.push(logOutput());
if (HTTP_URL) { outputs.push(httpOutput(HTTP_URL)); console.log(`HTTP 输出: ${HTTP_URL}`); }
console.log(`输出模式: ${outputSettings.mode === 'device' ? '直接驱动负鼠' : '仅界面/日志'}`);

let gameDir = path.resolve(profile.gameDir || arg('game', '.'));

function jsonRes(res, code, obj) {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(obj));
}

function readBody(req, cb) {
    let body = '';
    let tooBig = false;
    req.on('data', (chunk) => {
        body += chunk;
        if (body.length > 2 * 1024 * 1024) { tooBig = true; req.destroy(); }
    });
    req.on('end', () => {
        if (tooBig) { cb(new Error('请求体过大')); return; }
        cb(null, body);
    });
    req.on('error', (e) => cb(e));
}

function validateProfile(p) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) { throw new Error('profile 必须是对象'); }
    if (!Array.isArray(p.rules)) { throw new Error('rules 必须是数组'); }
    const seen = new Set();
    for (const r of p.rules) {
        if (!r || typeof r !== 'object') { throw new Error('规则必须是对象'); }
        if (!r.id || typeof r.id !== 'string') { throw new Error('规则缺少 id'); }
        if (seen.has(r.id)) { throw new Error('规则 id 重复：' + r.id); }
        seen.add(r.id);

        if (r.trigger && typeof r.trigger === 'object') {
            const t = r.trigger;
            if (t.source === 'expression') {
                if (typeof t.value !== 'string' || !t.value.trim()) { throw new Error(r.id + ' 的高级表达式为空'); }
                try { new vm.Script(t.value); } catch (e) { throw new Error(r.id + ' 的表达式语法错误：' + e.message); }
            } else if (t.source === 'var') {
                const hasId = t.id !== undefined && t.id !== null && t.id !== '' && Number.isFinite(Number(t.id));
                if (!t.name || (!hasId && !(p.vars && Object.prototype.hasOwnProperty.call(p.vars, t.name)))) {
                    throw new Error(r.id + ' 的变量不存在：' + (t.name || ''));
                }
                if (!Number.isFinite(Number(t.value))) { throw new Error(r.id + ' 的阈值不是数字'); }
            } else if (t.source === 'switch') {
                const hasId = t.id !== undefined && t.id !== null && t.id !== '' && Number.isFinite(Number(t.id));
                if (!t.name || (!hasId && !(p.switches && Object.prototype.hasOwnProperty.call(p.switches, t.name)))) {
                    throw new Error(r.id + ' 的开关不存在：' + (t.name || ''));
                }
            } else if (['msg', 'ticker', 'battlelog', 'ocr', 'unity', 'tickerId'].indexOf(t.source) < 0) {
                throw new Error(r.id + ' 的触发来源无效');
            } else if (t.source === 'tickerId') {
                if (t.value === undefined || String(t.value).trim() === '') { throw new Error(r.id + ' 缺少播报 ID'); }
            } else {
                if (t.value === undefined || String(t.value).trim() === '') { throw new Error(r.id + ' 缺少条件值'); }
            }
        } else if (typeof r.when === 'string' && r.when.trim()) {
            try { new vm.Script(r.when); } catch (e) { throw new Error(r.id + ' 的条件语法错误：' + e.message); }
        } else {
            throw new Error(r.id + ' 缺少 trigger 或 when');
        }

        if (r.outputs && typeof r.outputs === 'object') {
            const any = ['A', 'B'].some((ch) => {
                const o = r.outputs[ch];
                if (!o || !o.enabled) { return false; }
                return Number(o.strength) > 0 || (Array.isArray(o.steps) && o.steps.length > 0);
            });
            if (!any) { throw new Error(r.id + ' 至少需要一个通道，且强度大于 0'); }
        } else if (r.action && typeof r.action === 'object') {
            const a = Array.isArray(r.action) ? r.action[0] : r.action;
            if (!a || !a.channel) { throw new Error(r.id + ' 的 action 缺少 channel'); }
        } else {
            throw new Error(r.id + ' 缺少 outputs 或 action');
        }
    }
    return true;
}

function withJson(req, res, fn) {
    readBody(req, (err, body) => {
        if (err) { jsonRes(res, 400, { ok: false, error: err.message }); return; }
        let m;
        try { m = JSON.parse(body || '{}'); } catch (e) { jsonRes(res, 400, { ok: false, error: 'JSON 解析失败' }); return; }
        try { fn(m); } catch (e) { jsonRes(res, 400, { ok: false, error: e.message }); }
    });
}
function runAsync(res, fn) {
    Promise.resolve().then(fn).catch((e) => {
        jsonRes(res, 500, { ok: false, error: e.message });
    });
}
function findSystemAsset(name) {
    if (!/^[A-Za-z0-9_.\-]+$/.test(name)) { return null; }
    const roots = [
        path.join(gameDir, 'www', 'img', 'system'),
        path.join(gameDir, 'img', 'system')
    ];
    for (const root of roots) {
        const candidates = [path.join(root, name), path.join(root, name + '_')];
        for (const c of candidates) {
            try { if (fs.existsSync(c)) { return c; } } catch (e) { /* ignore */ }
        }
    }
    return null;
}

function readSystemAsset(file) {
    const buf = fs.readFileSync(file);
    if (!file.endsWith('_') || buf.length < 32 || buf.slice(0, 5).toString('latin1') !== 'RPGMV') {
        return buf;
    }
    try {
        const sysFiles = [
            path.join(gameDir, 'www', 'data', 'System.json'),
            path.join(gameDir, 'data', 'System.json')
        ];
        const sysFile = sysFiles.find((f) => fs.existsSync(f));
        if (!sysFile) { return buf; }
        const sys = JSON.parse(fs.readFileSync(sysFile, 'utf8').replace(/^\uFEFF/, ''));
        if (!sys.encryptionKey) { return buf; }
        const key = Buffer.from(String(sys.encryptionKey), 'hex');
        const body = Buffer.from(buf.slice(16));
        for (let i = 0; i < Math.min(16, body.length, key.length); i++) {
            body[i] ^= key[i];
        }
        return body;
    } catch (e) {
        return buf;
    }
}

if (require.main === module) {
    const server = net.createServer((socket) => {
        console.log('[+] 游戏端已连接');
        state.connected = true;
        broadcast({ type: 'conn', connected: true, ts: Date.now() });
        socket.setEncoding('utf8');
        let buf = '';
        socket.on('data', (chunk) => {
            buf += chunk;
            let idx;
            while ((idx = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, idx).trim();
                buf = buf.slice(idx + 1);
                if (!line) { continue; }
                let obj;
                try { obj = JSON.parse(line); } catch (e) { continue; }
                handle(obj);
            }
        });
        socket.on('close', () => {
            console.log('[-] 游戏端断开');
            state.connected = false;
            broadcast({ type: 'conn', connected: false, ts: Date.now() });
        });
        socket.on('error', () => { /* ignore */ });
    });
    server.listen(PORT, '127.0.0.1', () => {
        console.log(`\n监听 127.0.0.1:${PORT}，等待游戏连接…\n`);
    });

    // -----------------------------------------------------------------------
    // 可选的浏览器界面
    // -----------------------------------------------------------------------
    if (HTTP_PORT > 0) {
        const indexFile = path.join(WEB_DIR, 'index.html');
        const httpServer = http.createServer((req, res) => {
            const url = req.url.split('?')[0];

            if (url === '/' || url === '/index.html') {
                fs.readFile(indexFile, (err, data) => {
                    if (err) {
                        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
                        res.end('找不到 web/index.html：' + indexFile);
                        return;
                    }
                    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(data);
                });
                return;
            }

            if (url === '/i18n.js') {
                fs.readFile(path.join(WEB_DIR, 'i18n.js'), (err, data) => {
                    if (err) { res.writeHead(404); res.end('not found'); return; }
                    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
                    res.end(data);
                });
                return;
            }

            if (url === '/logo.png') {
                fs.readFile(path.join(WEB_DIR, 'logo.png'), (err, data) => {
                    if (err) { res.writeHead(404); res.end('not found'); return; }
                    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
                    res.end(data);
                });
                return;
            }

            if (url === '/state') {
                const body = JSON.stringify({
                    connected: state.connected,
                    mapId: state.mapId,
                    map: state.mapName,
                    message: state.message,
                    messageRaw: state.messageRaw,
                    messageEventName: state.messageEventName,
                    messageSpeaker: state.messageSpeaker,
                    battlelog: state.battlelog,
                    battlelogRaw: state.battlelogRaw,
                    actors: state.actors,
                    party: state.party,
                    ticker: state.ticker,
                    tickerRaw: state.tickerRaw,
                    tickerId: state.tickerId,
                    tickerKind: state.tickerKind,
                    ocr: state.ocr,
                    ocrRaw: state.ocrRaw,
                    unity: state.unityText,
                    unityName: state.unityName,
                    unityChoices: state.unityChoices,
                    actor: state.actor,
                    vars: state.vars,
                    switches: state.switches,
                    palette: state.palette,
                    rules: rules.map((r) => ({ id: r.id, active: r.active, enabled: r.enabled, when: r.when })),
                    output: outputSettings,
                    device: device.status(),
                    transport: transportSnapshot(),
    sensory: sensorySnapshot(),
                    gameDir: gameDir,
                    ts: Date.now()
                });
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                res.end(body);
                return;
            }

            if (url === '/api/profile' && req.method === 'GET') {
                const p = store.activeProject();
                const s = store.activeScene(p);
                jsonRes(res, 200, {
                    ok: true, profile: profile, output: outputSettings, gameDir: gameDir,
                    project: p ? { id: p.id, name: p.name, gameDir: p.gameDir } : null,
                    scene: s ? { id: s.id, name: s.name } : null,
                    projects: projectSummary()
                });
                return;
            }

            if (url === '/api/profile' && req.method === 'POST') {
                readBody(req, (err, body) => {
                    if (err) { jsonRes(res, 400, { ok: false, error: err.message }); return; }
                    try {
                        const p = JSON.parse(body);
                        validateProfile(p);
                        const proj = store.activeProject();
                        const scene = store.activeScene(proj);
                        if (!proj || !scene) { throw new Error('没有活动项目/场景'); }
                        store.setRules(proj.id, scene.id, p.rules);
                        if (p.output && p.output.mode) {
                            store.setOutput(proj.id, scene.id, { mode: p.output.mode === 'device' ? 'device' : 'display' });
                        }
                        if (p.vars && typeof p.vars === 'object') { proj.vars = p.vars; }
                        if (p.switches && typeof p.switches === 'object') { proj.switches = p.switches; }
                        store.save();
                        reloadActive();
                        console.log(`[配置] 已保存 ${p.rules.length} 条规则 (${proj.name} / ${scene.name})`);
                        jsonRes(res, 200, { ok: true, rules: p.rules.length });
                    } catch (e) {
                        jsonRes(res, 400, { ok: false, error: e.message });
                    }
                });
                return;
            }

            if (url === '/api/output' && req.method === 'POST') {
                readBody(req, (err, body) => {
                    if (err) { jsonRes(res, 400, { ok: false, error: err.message }); return; }
                    try {
                        const o = JSON.parse(body);
                        outputSettings.mode = o.mode === 'device' ? 'device' : (o.mode === 'display' ? 'display' : outputSettings.mode);
                        if (o.playbackMode !== undefined) {
                            outputSettings.playbackMode = o.playbackMode === 'realtime' ? 'realtime' : 'hold';
                        }
                        if (o.conflictMode !== undefined) {
                            outputSettings.conflictMode = normalizeConflictMode(o.conflictMode);
                        }
                        if (outputSettings.conflictMode !== 'queue') {
                            clearGapTimer();
                            processPairedQueue();
                        }
                        if (o.queueLimit !== undefined) {
                            outputSettings.queueLimit = normalizeQueueLimit(o.queueLimit);
                        }
                        if (o.releaseGapMode !== undefined) {
                            outputSettings.releaseGapMode = ['zero', 'manual', 'random'].includes(o.releaseGapMode) ? o.releaseGapMode : 'zero';
                        }
                        if (o.releaseGap !== undefined) {
                            outputSettings.releaseGap = clampNumber(o.releaseGap, 0, 10, 0);
                        }
                        if (o.releaseGapMin !== undefined) {
                            outputSettings.releaseGapMin = clampNumber(o.releaseGapMin, 0, 10, 0);
                        }
                        if (o.releaseGapMax !== undefined) {
                            outputSettings.releaseGapMax = clampNumber(o.releaseGapMax, 0, 10, 1);
                        }
                        if (o.sensoryMode !== undefined) {
                            outputSettings.sensoryMode = normalizeSensoryMode(o.sensoryMode);
                        }
                        if (o.sensoryDifficulty !== undefined) {
                            outputSettings.sensoryDifficulty = normalizeSensoryDifficulty(o.sensoryDifficulty);
                        }
                        if (o.sensoryPressure !== undefined) {
                            outputSettings.sensoryPressure = !!o.sensoryPressure;
                        }
                        if (o.sensoryFrequency !== undefined) {
                            outputSettings.sensoryFrequency = normalizeSensoryFrequency(o.sensoryFrequency);
                        }
                        if (o.sensoryReduce !== undefined) {
                            outputSettings.sensoryReduce = Math.max(0, Math.min(200, Number(o.sensoryReduce) || 0));
                        }
                        if (o.sensoryShowFailRate !== undefined) {
                            outputSettings.sensoryShowFailRate = !!o.sensoryShowFailRate;
                        }
                        if (o.sensoryLeak !== undefined) {
                            outputSettings.sensoryLeak = ['off', 'pending', 'current', 'history'].includes(o.sensoryLeak)
                                ? o.sensoryLeak : 'off';
                        }
                        if (o.sensoryBoostMode !== undefined) {
                            outputSettings.sensoryBoostMode = o.sensoryBoostMode === 'random' ? 'random' : 'fixed';
                        }
                        if (o.sensoryBoost !== undefined) {
                            const boost = Number(o.sensoryBoost);
                            outputSettings.sensoryBoost = [10, 20, 30, 40, 50].includes(boost) ? boost : 10;
                        }
                        if (o.sensoryBoostMin !== undefined) {
                            const boost = Number(o.sensoryBoostMin);
                            outputSettings.sensoryBoostMin = [10, 20, 30, 40, 50].includes(boost) ? boost : 10;
                        }
                        if (o.sensoryBoostMax !== undefined) {
                            const boost = Number(o.sensoryBoostMax);
                            outputSettings.sensoryBoostMax = [10, 20, 30, 40, 50].includes(boost) ? boost : 50;
                        }
                        if (o.maxStrengthA !== undefined) {
                            const maxA = Number(o.maxStrengthA);
                            outputSettings.maxStrengthA = Number.isFinite(maxA) ? Math.max(0, Math.min(200, Math.round(maxA))) : 200;
                        }
                        if (o.maxStrengthB !== undefined) {
                            const maxB = Number(o.maxStrengthB);
                            outputSettings.maxStrengthB = Number.isFinite(maxB) ? Math.max(0, Math.min(200, Math.round(maxB))) : 200;
                        }
                        const proj = store.activeProject();
                        const scene = store.activeScene(proj);
                        if (proj && scene) {
                            store.setOutput(proj.id, scene.id, {
                                mode: outputSettings.mode,
                                playbackMode: outputSettings.playbackMode,
                                conflictMode: outputSettings.conflictMode,
                                queueLimit: outputSettings.queueLimit,
                                releaseGapMode: outputSettings.releaseGapMode,
                                releaseGap: outputSettings.releaseGap,
                                releaseGapMin: outputSettings.releaseGapMin,
                                releaseGapMax: outputSettings.releaseGapMax,
                                sensoryMode: outputSettings.sensoryMode,
                                sensoryDifficulty: outputSettings.sensoryDifficulty,
                                sensoryPressure: outputSettings.sensoryPressure,
                                sensoryFrequency: outputSettings.sensoryFrequency,
                                sensoryReduce: outputSettings.sensoryReduce,
                                sensoryShowFailRate: outputSettings.sensoryShowFailRate,
                                sensoryLeak: outputSettings.sensoryLeak,
                                sensoryBoostMode: outputSettings.sensoryBoostMode,
                                sensoryBoost: outputSettings.sensoryBoost,
                                sensoryBoostMin: outputSettings.sensoryBoostMin,
                                sensoryBoostMax: outputSettings.sensoryBoostMax,
                                maxStrengthA: outputSettings.maxStrengthA,
                                maxStrengthB: outputSettings.maxStrengthB
                            });
                        }
                        profile.output = {
                            mode: outputSettings.mode,
                            playbackMode: outputSettings.playbackMode,
                            conflictMode: outputSettings.conflictMode,
                            queueLimit: outputSettings.queueLimit,
                            releaseGapMode: outputSettings.releaseGapMode,
                            releaseGap: outputSettings.releaseGap,
                            releaseGapMin: outputSettings.releaseGapMin,
                            releaseGapMax: outputSettings.releaseGapMax,
                            sensoryMode: outputSettings.sensoryMode,
                            sensoryDifficulty: outputSettings.sensoryDifficulty,
                            sensoryPressure: outputSettings.sensoryPressure,
                            sensoryFrequency: outputSettings.sensoryFrequency,
                            sensoryReduce: outputSettings.sensoryReduce,
                            sensoryShowFailRate: outputSettings.sensoryShowFailRate,
                            sensoryLeak: outputSettings.sensoryLeak,
                            sensoryBoostMode: outputSettings.sensoryBoostMode,
                            sensoryBoost: outputSettings.sensoryBoost,
                            sensoryBoostMin: outputSettings.sensoryBoostMin,
                            sensoryBoostMax: outputSettings.sensoryBoostMax,
                            maxStrengthA: outputSettings.maxStrengthA,
                            maxStrengthB: outputSettings.maxStrengthB
                        };
                        broadcast({ type: 'config', profile: profile, output: outputSettings, ts: Date.now() });
                        console.log(`[输出] 模式=${outputSettings.mode} 播放=${outputSettings.playbackMode} 冲突=${outputSettings.conflictMode} 队列=${outputSettings.queueLimit}`);
                        jsonRes(res, 200, { ok: true, output: outputSettings });
                    } catch (e) {
                        jsonRes(res, 400, { ok: false, error: e.message });
                    }
                });
                return;
            }

            // ---------------- 项目 / 场景 / 预设 ----------------
            if (url === '/api/projects' && req.method === 'GET') {
                jsonRes(res, 200, { ok: true, active: store.data.activeProject, projects: projectSummary() });
                return;
            }

            if (url === '/api/projects' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const p = store.createProject(m.name, m.gameDir, {
                        vars: {}, switches: {}, rules: []
                    });
                    reloadActive();
                    jsonRes(res, 200, { ok: true, project: { id: p.id, name: p.name }, projects: projectSummary() });
                });
                return;
            }

            if (url === '/api/projects/import' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const obj = JSON.parse(m.content);
                    const src = obj.project || obj;
                    if (!src || !Array.isArray(src.scenes)) { throw new Error('不是有效的项目文件'); }
                    const p = store.createProject(src.name, src.gameDir, { vars: src.vars, switches: src.switches, rules: [] });
                    p.scenes = src.scenes.map((s, i) => ({
                        id: 's_' + Date.now().toString(36) + i,
                        name: s.name || ('场景' + (i + 1)),
                        rules: s.rules || [],
                        output: s.output || { mode: 'device' }
                    }));
                    p.activeScene = p.scenes[0].id;
                    store.save();
                    reloadActive();
                    jsonRes(res, 200, { ok: true, project: { id: p.id, name: p.name }, projects: projectSummary() });
                });
                return;
            }

            let mm = url.match(/^\/api\/projects\/([^/]+)\/export$/);
            if (mm && req.method === 'GET') {
                jsonRes(res, 200, { ok: true, data: store.exportProject(decodeURIComponent(mm[1])) });
                return;
            }

            mm = url.match(/^\/api\/projects\/([^/]+)\/activate$/);
            if (mm && req.method === 'POST') {
                store.activateProject(decodeURIComponent(mm[1]));
                reloadActive();
                jsonRes(res, 200, { ok: true, projects: projectSummary() });
                return;
            }

            mm = url.match(/^\/api\/projects\/([^/]+)\/scenes$/);
            if (mm && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const s = store.createScene(decodeURIComponent(mm[1]), m.name);
                    reloadActive();
                    jsonRes(res, 200, { ok: true, scene: { id: s.id, name: s.name }, projects: projectSummary() });
                });
                return;
            }

            mm = url.match(/^\/api\/projects\/([^/]+)\/scenes\/([^/]+)\/activate$/);
            if (mm && req.method === 'POST') {
                store.activateScene(decodeURIComponent(mm[1]), decodeURIComponent(mm[2]));
                reloadActive();
                jsonRes(res, 200, { ok: true, projects: projectSummary() });
                return;
            }

            mm = url.match(/^\/api\/projects\/([^/]+)\/scenes\/([^/]+)$/);
            if (mm) {
                const pid = decodeURIComponent(mm[1]);
                const sid = decodeURIComponent(mm[2]);
                if (req.method === 'PATCH') {
                    withJson(req, res, (m) => {
                        const s = store.renameScene(pid, sid, m.name);
                        reloadActive();
                        jsonRes(res, 200, { ok: true, scene: { id: s.id, name: s.name }, projects: projectSummary() });
                    });
                    return;
                }
                if (req.method === 'DELETE') {
                    store.deleteScene(pid, sid);
                    reloadActive();
                    jsonRes(res, 200, { ok: true, projects: projectSummary() });
                    return;
                }
            }

            mm = url.match(/^\/api\/projects\/([^/]+)$/);
            if (mm) {
                const pid = decodeURIComponent(mm[1]);
                if (req.method === 'PATCH') {
                    withJson(req, res, (m) => {
                        const p = store.getProject(pid);
                        if (!p) { throw new Error('项目不存在'); }
                        if (m.name !== undefined) {
                            store.renameProject(pid, m.name);
                        }
                        if (m.gameDir !== undefined) {
                            const dir = String(m.gameDir || '').trim();
                            p.gameDir = dir ? path.resolve(dir) : '';
                            store.save();
                        }
                        reloadActive();
                        jsonRes(res, 200, { ok: true, project: { id: p.id, name: p.name, gameDir: p.gameDir }, projects: projectSummary() });
                    });
                    return;
                }
                if (req.method === 'DELETE') {
                    store.deleteProject(pid);
                    reloadActive();
                    jsonRes(res, 200, { ok: true, projects: projectSummary() });
                    return;
                }
            }

            if (url === '/api/scene/export' && req.method === 'GET') {
                const p = store.activeProject();
                const s = store.activeScene(p);
                jsonRes(res, 200, { ok: true, name: s.name, rules: s.rules });
                return;
            }

            if (url === '/api/scene/import-new' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const obj = JSON.parse(m.content);
                    const p = store.activeProject();
                    if (!p) { throw new Error('没有活动项目'); }
                    let name = String((obj && obj.name) || '导入场景').trim() || '导入场景';
                    const base = name;
                    let n = 2;
                    while (p.scenes.some((s) => s.name === name)) {
                        name = base + ' (' + n + ')';
                        n += 1;
                    }
                    const scene = store.createScene(p.id, name);
                    scene.rules = Array.isArray(obj && obj.rules) ? obj.rules : [];
                    scene.output = (obj && obj.output) || { mode: 'device' };
                    store.save();
                    reloadActive();
                    jsonRes(res, 200, { ok: true, scene: { id: scene.id, name: scene.name, rules: scene.rules.length } });
                });
                return;
            }

            if (url === '/api/scene/import' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const obj = JSON.parse(m.content);
                    const p = store.activeProject();
                    const s = store.activeScene(p);
                    store.importScene(p.id, s.id, obj, m.replace !== false);
                    reloadActive();
                    jsonRes(res, 200, { ok: true, rules: s.rules.length });
                });
                return;
            }

            if (url === '/api/catalog/start' && req.method === 'POST') {
                catalogProject = store.data.activeProject;
                catalogReadUntil = Date.now() + CATALOG_READ_MS;
                jsonRes(res, 200, {
                    ok: true, until: catalogReadUntil, project: catalogProject,
                    vars: profile.vars, switches: profile.switches,
                    maxVars: MAX_CATALOG_VARS, maxSwitches: MAX_CATALOG_SWITCHES
                });
                return;
            }

            if (url === '/api/catalog/clear' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const p = store.activeProject();
                    if (!p) { throw new Error('项目不存在'); }
                    const kind = String(m.kind || 'all');
                    const keepVars = new Set();
                    const keepSwitches = new Set();
                    const scene = store.activeScene(p);
                    for (const r of (scene && scene.rules) || []) {
                        const t = r.trigger || {};
                        if (t.source === 'var' && t.name) { keepVars.add(t.name); }
                        if (t.source === 'switch' && t.name) { keepSwitches.add(t.name); }
                        if (t.source === 'expression' && t.value) {
                            for (const name of Object.keys(p.vars || {})) {
                                if (String(t.value).indexOf(name) >= 0) { keepVars.add(name); }
                            }
                            for (const name of Object.keys(p.switches || {})) {
                                if (String(t.value).indexOf(name) >= 0) { keepSwitches.add(name); }
                            }
                        }
                    }
                    if (kind === 'var' || kind === 'vars' || kind === 'all') {
                        for (const name of Object.keys(p.vars || {})) {
                            if (!keepVars.has(name)) { delete p.vars[name]; }
                        }
                    }
                    if (kind === 'switch' || kind === 'switches' || kind === 'all') {
                        for (const name of Object.keys(p.switches || {})) {
                            if (!keepSwitches.has(name)) { delete p.switches[name]; }
                        }
                    }
                    store.save();
                    reloadActive();
                    jsonRes(res, 200, { ok: true, vars: profile.vars, switches: profile.switches, keptVars: Array.from(keepVars), keptSwitches: Array.from(keepSwitches) });
                });
                return;
            }

            if (url === '/api/catalog/broadcast' && req.method === 'GET') {
                const items = extractVarRefs(state.tickerRaw).map((id) => {
                    const name = varById.get(id) || '';
                    return { id: id, name: name, value: state.vars[id] };
                });
                if (catalogReading()) {
                    items.forEach((x) => { if (x.name) { learnCatalog('var', x.name, x.id); } });
                }
                jsonRes(res, 200, { ok: true, items: items, ticker: state.tickerRaw || '' });
                return;
            }

            // ---------------- 波形库 ----------------
            if (url === '/api/waves' && req.method === 'GET') {
                jsonRes(res, 200, { ok: true, waves: waves.list() });
                return;
            }

            if (url === '/api/waves/preview' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const files = Array.isArray(m.files) ? m.files : [];
                    const used = new Set(waves.custom.map((w) => w.name));
                    const names = [];
                    const errors = [];
                    files.forEach((f) => {
                        try {
                            const list = parsePulse(f.content, f.filename || '导入波形');
                            list.forEach((w) => {
                                const duplicate = used.has(w.name);
                                names.push({ filename: f.filename || '', name: w.name, duplicate: duplicate });
                                used.add(w.name);
                            });
                        } catch (e) {
                            errors.push({ filename: f.filename || '', error: e.message });
                        }
                    });
                    jsonRes(res, 200, { ok: true, names: names, duplicates: names.filter((x) => x.duplicate), errors: errors });
                });
                return;
            }

            if (url === '/api/waves/import' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const list = parsePulse(m.content, m.filename || '导入波形');
                    const renameDuplicates = !!m.renameDuplicates;
                    const policy = ['rename', 'skip', 'overwrite'].indexOf(m.duplicatePolicy) >= 0
                        ? m.duplicatePolicy
                        : (renameDuplicates ? 'rename' : 'overwrite');
                    const used = new Set(waves.custom.map((w) => w.name));
                    const imported = [];
                    const renamed = [];
                    const skipped = [];
                    const overwritten = [];
                    list.forEach((w) => {
                        let name = w.name;
                        if (used.has(name)) {
                            if (policy === 'skip') {
                                skipped.push(name);
                                return;
                            }
                            if (policy === 'overwrite') {
                                overwritten.push(name);
                            } else {
                                const from = name;
                                let base = String(name).replace(/\s*\(\d+\)\s*$/, '');
                                if (!base) { base = String(name || '导入波形'); }
                                let n = 2;
                                while (used.has(base + ' (' + n + ')')) { n++; }
                                name = base + ' (' + n + ')';
                                renamed.push({ from: from, to: name });
                            }
                        }
                        used.add(name);
                        waves.addCustom(name, w.points, w.header);
                        imported.push(name);
                    });
                    jsonRes(res, 200, { ok: true, imported: imported, renamed: renamed, skipped: skipped, overwritten: overwritten, waves: waves.list() });
                });
                return;
            }

            if (url === '/api/waves/export' && req.method === 'GET') {
                const q = new URL(req.url, 'http://localhost').searchParams;
                const name = q.get('name') || 'const';
                jsonRes(res, 200, { ok: true, filename: name + '.pulse', content: waves.toPulseText(name) });
                return;
            }

            mm = url.match(/^\/api\/waves\/([^/]+)$/);
            if (mm && req.method === 'DELETE') {
                waves.removeCustom(decodeURIComponent(mm[1]));
                jsonRes(res, 200, { ok: true, waves: waves.list() });
                return;
            }

            // ---------------- 游戏插件安装 ----------------
            function pickGameInstaller(dir) {
                try {
                    if (unityInstaller.detect(dir).ok) { return unityInstaller; }
                } catch (e) { /* fallback */ }
                return installer;
            }

            if (url === '/api/game/status' && req.method === 'GET') {
                const q = new URL(req.url, 'http://localhost').searchParams;
                const dir = q.get('dir') || profile.gameDir || '';
                const inst = pickGameInstaller(dir);
                jsonRes(res, 200, { ok: true, status: inst.status(dir) });
                return;
            }

            if (url === '/api/game/install' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const inst = pickGameInstaller(m.gameDir);
                    const r = inst.install(m.gameDir);
                    const proj = store.activeProject();
                    if (proj && m.gameDir) {
                        proj.gameDir = path.resolve(m.gameDir);
                        store.save();
                        reloadActive();
                    }
                    jsonRes(res, 200, { ok: true, result: r, status: inst.status(m.gameDir) });
                });
                return;
            }

            if (url === '/api/game/remove' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const inst = pickGameInstaller(m.gameDir);
                    const r = inst.remove(m.gameDir);
                    jsonRes(res, 200, { ok: true, result: r, status: inst.status(m.gameDir) });
                });
                return;
            }

            if (url === '/api/game/browse' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const mode = m.mode === 'file' ? 'file' : 'folder';
                    execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', BROWSE_SCRIPT, '-Mode', mode], { windowsHide: true, encoding: 'utf8' }, (err, stdout) => {
                        if (err) { jsonRes(res, 500, { ok: false, error: err.message }); return; }
                        const raw = String(stdout || '').trim();
                        let picked = '';
                        if (raw) {
                            if (/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
                                try { picked = Buffer.from(raw, 'base64').toString('utf8'); } catch (e) { picked = ''; }
                            } else {
                                // 兼容旧版 browse.ps1 直接输出的路径
                                picked = raw;
                            }
                        }
                        jsonRes(res, 200, { ok: true, path: picked });
                    });
                });
                return;
            }

            // ---------------- OCR（Windows OCR，本地） ----------------
            if (url === '/api/ocr/status' && req.method === 'GET') {
                jsonRes(res, 200, { ok: true, status: ocr.status() });
                return;
            }

            if (url === '/api/ocr/start' && req.method === 'POST') {
                runAsync(res, async () => {
                    await ocr.ensure();
                    const languages = await ocr.listLanguages();
                    broadcast({ type: 'ocr', status: ocr.status(), ts: Date.now() });
                    jsonRes(res, 200, { ok: true, status: ocr.status(), languages: languages });
                });
                return;
            }

            if (url === '/api/ocr/stop' && req.method === 'POST') {
                runAsync(res, async () => {
                    await ocr.stop();
                    state.ocr = '';
                    state.ocrRaw = '';
                    scheduleEval();
                    broadcast({ type: 'ocr', text: '', status: ocr.status(), ts: Date.now() });
                    jsonRes(res, 200, { ok: true, status: ocr.status() });
                });
                return;
            }

            if (url === '/api/ocr/shot' && req.method === 'POST') {
                runAsync(res, async () => {
                    const file = path.join(DATA_DIR, 'ocr-shot.png');
                    const r = await ocr.screenshot(file, null);
                    jsonRes(res, 200, {
                        ok: true, url: '/api/ocr/shot.png?t=' + Date.now(),
                        x: r.x, y: r.y, width: r.width, height: r.height
                    });
                });
                return;
            }

            if (url === '/api/ocr/shot.png' && req.method === 'GET') {
                const file = path.join(DATA_DIR, 'ocr-shot.png');
                fs.readFile(file, (err, data) => {
                    if (err) { res.writeHead(404); res.end('no screenshot'); return; }
                    res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
                    res.end(data);
                });
                return;
            }

            if (url === '/api/ocr/recognize' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const region = m.region || {};
                    const lang = String(m.lang || '');
                    if (!region.w || !region.h) { throw new Error('请先框选 OCR 区域'); }
                    ocr.recognize({
                        x: Math.round(region.x), y: Math.round(region.y),
                        w: Math.round(region.w), h: Math.round(region.h)
                    }, lang).then((r) => {
                        jsonRes(res, 200, { ok: true, text: r.text, lines: r.lines });
                    }).catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                });
                return;
            }

            if (url === '/api/ocr/monitor/start' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const region = m.region || {};
                    if (!region.w || !region.h) { throw new Error('请先框选 OCR 区域'); }
                    ocr.startMonitor({
                        region: {
                            x: Math.round(region.x), y: Math.round(region.y),
                            w: Math.round(region.w), h: Math.round(region.h)
                        },
                        lang: String(m.lang || ''),
                        intervalMs: Number(m.intervalMs) || 1500
                    }, (text) => {
                        state.ocr = text;
                        state.ocrRaw = text;
                        state.ocrAt = Date.now();
                        scheduleEval();
                        broadcast({ type: 'ocr', text: text, status: ocr.status(), ts: Date.now() });
                    }).then((s) => jsonRes(res, 200, { ok: true, status: s }))
                        .catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                });
                return;
            }

            if (url === '/api/ocr/monitor/stop' && req.method === 'POST') {
                ocr.stopMonitor();
                state.ocr = '';
                state.ocrRaw = '';
                scheduleEval();
                broadcast({ type: 'ocr', text: '', status: ocr.status(), ts: Date.now() });
                jsonRes(res, 200, { ok: true, status: ocr.status() });
                return;
            }
            if (url === '/api/rules/test' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const rule = rules.filter((r) => r.id === m.id)[0];
                    if (!rule) { throw new Error('规则不存在'); }
                    const actions = Array.isArray(rule.action) ? rule.action : [rule.action];
                    const applied = device.testActions(actions, Number(m.seconds) || 3);
                    broadcast({ type: 'log', text: '测试规则 ' + rule.id + '：' + JSON.stringify(applied), ts: Date.now() });
                    jsonRes(res, 200, { ok: true, applied: applied });
                });
                return;
            }
            if (url === '/api/sensory/start' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const mode = m.mode === 'complete' ? 'complete' : 'normal';
                    outputSettings.sensoryMode = mode;
                    outputSettings.sensoryDifficulty = normalizeSensoryDifficulty(m.difficulty);
                    outputSettings.sensoryPressure = !!m.pressure;
                    outputSettings.sensoryFrequency = normalizeSensoryFrequency(m.frequency);
                    sensoryStart(mode);
                    jsonRes(res, 200, { ok: true, sensory: sensorySnapshot(), output: outputSettings });
                });
                return;
            }

            if (url === '/api/sensory/abort' && req.method === 'POST') {
                sensoryAbort(false);
                jsonRes(res, 200, { ok: true, sensory: sensorySnapshot(), output: outputSettings });
                return;
            }

            if (url === '/api/sensory/button' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const button = String(m.button || '');
                    if (!['provoke', 'endure'].includes(button)) { throw new Error('未知的按钮'); }
                    sensoryButton(button);
                    jsonRes(res, 200, { ok: true, sensory: sensorySnapshot() });
                });
                return;
            }

            if (url === '/api/transport' && req.method === 'POST') {
                withJson(req, res, (m) => {
                    const action = String(m.action || '');
                    if (!['play', 'pause', 'stop'].includes(action)) { throw new Error('未知的播放控制'); }
                    setTransport(action);
                    const status = transportSnapshot();
                    broadcast({ type: 'transport', transport: status, ts: Date.now() });
                    jsonRes(res, 200, { ok: true, transport: status });
                });
                return;
            }

            if (url === '/api/device/scan' && req.method === 'POST') {
                runAsync(res, async () => {
                    const devices = await device.scan();
                    jsonRes(res, 200, { ok: true, devices: devices });
                });
                return;
            }

            if (url === '/api/device' && req.method === 'GET') {
                jsonRes(res, 200, { ok: true, device: device.status(), mode: outputSettings.mode, transport: { state: transport.state } });
                return;
            }

            if (url === '/api/device/connect' && req.method === 'POST') {
                readBody(req, (err, body) => {
                    if (err) { jsonRes(res, 400, { ok: false, error: err.message }); return; }
                    let address = '';
                    try { address = String(JSON.parse(body).address || ''); } catch (e) { }
                    if (!/^[0-9a-fA-F]{12}$/.test(address.replace(/:/g, ''))) {
                        jsonRes(res, 400, { ok: false, error: '地址格式应为 12 位十六进制' });
                        return;
                    }
                    device.connect(address.replace(/:/g, ''))
                        .then((r) => {
                            broadcast({ type: 'device', device: device.status(), ts: Date.now() });
                            jsonRes(res, 200, { ok: true, device: device.status(), result: r });
                        })
                        .catch((e) => jsonRes(res, 500, { ok: false, error: e.message, device: device.status() }));
                });
                return;
            }

            if (url === '/api/device/disconnect' && req.method === 'POST') {
                device.disconnect()
                    .then(() => {
                        broadcast({ type: 'device', device: device.status(), ts: Date.now() });
                        jsonRes(res, 200, { ok: true, device: device.status() });
                    })
                    .catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                return;
            }

            if (url === '/api/device/test' && req.method === 'POST') {
                readBody(req, (err, body) => {
                    if (err) { jsonRes(res, 400, { ok: false, error: err.message }); return; }
                    let m = {};
                    try { m = JSON.parse(body); } catch (e) { }
                    const a = Math.max(0, Math.min(200, Number(m.a) || 0));
                    const b = Math.max(0, Math.min(200, Number(m.b) || 0));
                    const fallbackSeconds = Math.max(0.05, Math.min(600, Number(m.seconds) || 3));
                    const secondsA = Math.max(0.05, Math.min(600, Number(m.secondsA) || fallbackSeconds));
                    const secondsB = Math.max(0.05, Math.min(600, Number(m.secondsB) || fallbackSeconds));
                    const waveA = String(m.waveA || m.pattern || 'const');
                    const waveB = String(m.waveB || m.pattern || 'const');
                    const channel = String(m.channel || '').toUpperCase();
                    if (channel === 'A' || channel === 'B') {
                        const strength = channel === 'A' ? a : b;
                        const wave = channel === 'A' ? waveA : waveB;
                        const sec = channel === 'A' ? secondsA : secondsB;
                        device.testChannel(channel, strength, wave, sec)
                            .then((r) => {
                                setTimeout(() => { broadcast({ type: 'device', device: device.status(), ts: Date.now() }); }, sec * 1000 + 200);
                                jsonRes(res, 200, { ok: true, channel: channel, a: a, b: b, secondsA: sec, secondsB: sec, waveA: r.wave, waveB: r.wave, wave: r.wave, device: device.status(), serverNow: Date.now() });
                            })
                            .catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                        return;
                    }
                    device.test(a, b, waveA, waveB, secondsA, secondsB)
                        .then((r) => {
                            setTimeout(() => { broadcast({ type: 'device', device: device.status(), ts: Date.now() }); }, Math.max(secondsA, secondsB) * 1000 + 200);
                            jsonRes(res, 200, { ok: true, a: a, b: b, secondsA: secondsA, secondsB: secondsB, waveA: r.waveA, waveB: r.waveB, device: device.status(), serverNow: Date.now() });
                        })
                        .catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                });
                return;
            }

            if (url === '/api/device/stop' && req.method === 'POST') {
                readBody(req, (err, body) => {
                    let m = {};
                    try { m = JSON.parse(body || '{}'); } catch (e) { }
                    const channel = String(m.channel || '').toUpperCase();
                    if (channel === 'A' || channel === 'B') {
                        device.stopChannel(channel);
                    } else {
                        device.stopAll();
                    }
                    device.setStrength(device.channels.A.strength, device.channels.B.strength)
                        .then(() => jsonRes(res, 200, { ok: true, device: device.status() }))
                        .catch((e) => jsonRes(res, 500, { ok: false, error: e.message }));
                });
                return;
            }

            const assetPath = url.split('?')[0];
            if (assetPath.startsWith('/assets/system/')) {
                const name = decodeURIComponent(assetPath.slice('/assets/system/'.length));
                const file = findSystemAsset(name);
                if (!file) {
                    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
                    res.end('asset not found');
                    return;
                }
                res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store, no-cache, must-revalidate' });
                res.end(readSystemAsset(file));
                return;
            }

            if (url === '/events') {
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-store',
                    'connection': 'keep-alive'
                });
                res.write(': connected\n\n');
                sseClients.add(res);
                const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 15000);
                req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
                return;
            }

            res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('not found');
        });

        httpServer.listen(HTTP_PORT, '127.0.0.1', () => {
            const url = `http://127.0.0.1:${HTTP_PORT}`;
            console.log(`界面: ${url}`);
            if (OPEN_BROWSER) {
                try {
                    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
                } catch (e) { /* ignore */ }
            }
        });
    }

    const cleanupAndExit = async () => {
        console.log('\n退出');
        try { await device.shutdown(); } catch (e) { }
        try { await ocr.stop(); } catch (e) { }
        process.exit(0);
    };
    process.on('SIGINT', cleanupAndExit);
    process.on('SIGTERM', cleanupAndExit);
    process.on('SIGHUP', cleanupAndExit);
}

module.exports = { handle, state, rules, evaluateAll, buildContext };
