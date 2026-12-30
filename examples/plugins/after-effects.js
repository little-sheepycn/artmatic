/**
 * example-after-effects — Adobe After Effects (.jsx 导出 / .aejson 双向回导) 示例插件（API v5）。
 *
 * - 导出（.jsx，支持 file / zip / directory）：生成可直接用 AE「文件 → 脚本 → 运行脚本文件」
 *   打开的 ExtendScript；在 zip/directory 模式下同时打包 media/、baked/（排版元素支持逐层
 *   `ctx.typography.rasterizeElement` 光栅化）、`project.aejson` 往返快照与 `export-from-ae.jsx`
 *   辅助回导脚本。
 * - 导入（.aejson，targetProject: true）：避免与内置 `.json` 冲突，解析 `artmatic-ae-comp`
 *   映射合成尺寸/帧率/时长、标记、视频/图片/纯色/文字/音频层、变换与不透明度关键帧及混合模式，
 *   缺失素材生成 [缺失] 占位并支持一键重连。
 */

const RELINK_STATE_KEY = 'pendingRelinks';
const MISSING_COLOR = '#2d3748';
const AE_FORMAT = 'artmatic-ae-comp';

const BLEND_TO_AE = {
  normal: 'BlendingMode.NORMAL',
  multiply: 'BlendingMode.MULTIPLY',
  add: 'BlendingMode.ADD',
  screen: 'BlendingMode.SCREEN',
  overlay: 'BlendingMode.OVERLAY',
  difference: 'BlendingMode.DIFFERENCE',
  exclusion: 'BlendingMode.EXCLUSION',
  subtract: 'BlendingMode.SUBTRACT',
};

const AE_TO_BLEND = {
  NORMAL: 'normal',
  MULTIPLY: 'multiply',
  ADD: 'add',
  SCREEN: 'screen',
  OVERLAY: 'overlay',
  DIFFERENCE: 'difference',
  EXCLUSION: 'exclusion',
  SUBTRACT: 'subtract',
};

function baseName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  const parts = s.split(/[\\/]/);
  return (parts[parts.length - 1] || '').trim();
}

function normKey(name) {
  return baseName(name).toLowerCase();
}

function safeFileStem(name) {
  const s = String(name || 'composition').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return s || 'composition';
}

function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return [0, 0, 0];
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255].map(
    (v) => Math.round(v * 1000) / 1000,
  );
}

function rgb01ToHex(rgb) {
  if (!Array.isArray(rgb) || rgb.length < 3) return '#000000';
  const ch = (v) =>
    Math.max(0, Math.min(255, Math.round(Number(v) * 255)))
      .toString(16)
      .padStart(2, '0');
  return `#${ch(rgb[0])}${ch(rgb[1])}${ch(rgb[2])}`;
}

function indexAssetsByBase(api) {
  const map = new Map();
  for (const asset of api.assets.list()) {
    const key = normKey(asset.name);
    if (key && !map.has(key)) map.set(key, asset);
  }
  return map;
}

function collectReferencedMedia(project) {
  const ids = new Set();
  for (const tr of project.tracks || []) {
    for (const c of tr.clips || []) {
      if (c.kind === 'audio' && c.assetId) ids.add(c.assetId);
      if (c.kind === 'source' && (c.source.type === 'video' || c.source.type === 'image') && c.source.assetId) {
        ids.add(c.source.assetId);
      }
    }
  }
  return [...ids];
}

function countProceduralAndTypo(project) {
  let proc = 0;
  let typo = 0;
  for (const tr of project.tracks || []) {
    if (tr.kind !== 'visual') continue;
    for (const c of tr.clips || []) {
      if (c.kind !== 'source') continue;
      if (c.source.type === 'algo' || c.source.type === 'three' || c.source.type === 'layout') proc++;
      if (c.source.type === 'text') typo++;
    }
  }
  return { proc, typo };
}

/* ---------------------------------------------------------- AEJSON 序列化 */

export function serializeAeJson(project, opts = {}) {
  const fps = Math.max(1, Number(project.fps) || 30);
  const w = project.resolution?.w || 1920;
  const h = project.resolution?.h || 1080;
  const duration = Math.max(1, Number(project.duration) || 1);
  const assets = project.assets || {};
  const mediaMap = opts.mediaMap || new Map();
  const bakedMap = opts.bakedMap || new Map();
  const typoLayers = opts.typoLayers || new Map();

  const layers = [];
  for (const tr of project.tracks || []) {
    for (const c of tr.clips || []) {
      const common = {
        name: c.label || 'Layer',
        trackName: tr.name || (tr.kind === 'audio' ? 'Audio' : 'Video'),
        inPoint: c.start,
        outPoint: c.end,
        startTime: c.start,
        fadeSec: c.fadeSec || 0,
      };
      if (c.kind === 'audio') {
        const asset = assets[c.assetId];
        layers.push({
          ...common,
          type: 'audio',
          mediaPath: asset ? mediaMap.get(asset.id) || asset.name : '',
          srcIn: c.srcIn || 0,
          gainDb: c.gainDb || 0,
        });
      } else if (c.kind === 'effect') {
        layers.push({ ...common, type: 'adjustment' });
      } else if (c.kind === 'source') {
        const tf = c.transform || { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 };
        const baseLayer = {
          ...common,
          blendMode: String(c.blend || 'normal').toUpperCase(),
          opacity: Math.round((c.opacity ?? 1) * 1000) / 10,
          position: [Math.round(tf.x * w * 100) / 100, Math.round(tf.y * h * 100) / 100],
          scale: [Math.round((tf.sx ?? 1) * 10000) / 100, Math.round((tf.sy ?? 1) * 10000) / 100],
          rotation: Math.round(((tf.rot ?? 0) * 180) / Math.PI * 100) / 100,
          keyframes: {},
        };
        for (const [k, curve] of Object.entries(c.curves || {})) {
          if (curve && Array.isArray(curve.keys) && curve.keys.length) {
            baseLayer.keyframes[k] = curve.keys.map((pt) => ({ t: pt.t, v: pt.v }));
          }
        }
        if (c.source.type === 'video' || c.source.type === 'image') {
          const asset = assets[c.source.assetId];
          layers.push({
            ...baseLayer,
            type: 'footage',
            mediaKind: c.source.type,
            mediaPath: asset ? mediaMap.get(asset.id) || asset.name : '',
            srcIn: c.source.type === 'video' ? c.source.srcIn || 0 : 0,
            stretch: c.source.type === 'video' && c.source.speed > 0 ? Math.round((100 / c.source.speed) * 100) / 100 : 100,
          });
        } else if (c.source.type === 'solid') {
          layers.push({ ...baseLayer, type: 'solid', color: hexToRgb01(c.source.color || '#000000') });
        } else if (c.source.type === 'subtitle') {
          layers.push({ ...baseLayer, type: 'text', text: c.source.text || '' });
        } else if (c.source.type === 'text' && typoLayers.has(c.id)) {
          for (const elLayer of typoLayers.get(c.id)) {
            layers.push({
              ...baseLayer,
              name: `${c.label || 'Text'} - ${elLayer.id}`,
              type: 'footage',
              mediaKind: 'image',
              mediaPath: elLayer.path,
              position: [elLayer.box.x + elLayer.box.w / 2, elLayer.box.y + elLayer.box.h / 2],
              scale: [100, 100],
            });
          }
        } else if (bakedMap.has(c.id)) {
          layers.push({
            ...baseLayer,
            type: 'footage',
            mediaKind: 'image',
            mediaPath: bakedMap.get(c.id),
            scale: [100, 100],
          });
        } else if (c.source.type === 'text') {
          const text = (c.source.doc?.elements || []).filter((e) => e?.type === 'text').map((e) => e.text).join('\n');
          layers.push({ ...baseLayer, type: 'text', text });
        } else {
          layers.push({ ...baseLayer, type: 'solid', color: [0.15, 0.19, 0.25] });
        }
      }
    }
  }

  return {
    format: AE_FORMAT,
    version: 1,
    comp: {
      name: project.name || 'Artmatic Comp',
      width: w,
      height: h,
      frameRate: fps,
      duration,
    },
    markers: (project.sections || []).map((s) => ({ time: s.start || 0, comment: s.name || 'Marker' })),
    layers,
  };
}

export function serializeAeJsx(aeJson) {
  const payload = JSON.stringify(aeJson, null, 2);
  return `// Generated by Artmatic example-after-effects plugin
// Run in After Effects via: File -> Scripts -> Run Script File...
(function () {
  var DATA = ${payload};
  var scriptDir = File($.fileName).parent;

  function resolveFile(rel) {
    if (!rel) return null;
    var f = new File(scriptDir.fsName + '/' + rel);
    return f.exists ? f : null;
  }

  function importFootage(rel) {
    var f = resolveFile(rel);
    if (!f) return null;
    try {
      return app.project.importFile(new ImportOptions(f));
    } catch (e) {
      return null;
    }
  }

  app.beginUndoGroup('Import ' + DATA.comp.name);
  try {
    var comp = app.project.items.addComp(
      DATA.comp.name,
      DATA.comp.width,
      DATA.comp.height,
      1,
      DATA.comp.duration,
      DATA.comp.frameRate
    );

    for (var m = 0; m < DATA.markers.length; m++) {
      var mk = DATA.markers[m];
      comp.markerProperty.setValueAtTime(mk.time, new MarkerValue(mk.comment));
    }

    for (var i = 0; i < DATA.layers.length; i++) {
      var def = DATA.layers[i];
      var layer = null;

      if (def.type === 'solid') {
        layer = comp.layers.addSolid(def.color || [0, 0, 0], def.name, DATA.comp.width, DATA.comp.height, 1, DATA.comp.duration);
      } else if (def.type === 'text') {
        layer = comp.layers.addText(def.text || '');
        layer.name = def.name;
      } else if (def.type === 'adjustment') {
        layer = comp.layers.addSolid([1, 1, 1], def.name, DATA.comp.width, DATA.comp.height, 1, DATA.comp.duration);
        layer.adjustmentLayer = true;
      } else if (def.type === 'footage' || def.type === 'audio') {
        var ft = importFootage(def.mediaPath);
        if (ft) {
          layer = comp.layers.add(ft);
          layer.name = def.name;
          if (def.srcIn) layer.startTime = def.inPoint - def.srcIn;
          if (def.stretch && def.stretch !== 100) layer.stretch = def.stretch;
        } else if (def.type === 'footage') {
          layer = comp.layers.addSolid([0.18, 0.22, 0.28], '[Missing] ' + def.name, DATA.comp.width, DATA.comp.height, 1, DATA.comp.duration);
        }
      }

      if (!layer) continue;
      layer.inPoint = def.inPoint;
      layer.outPoint = def.outPoint;

      if (def.type !== 'audio') {
        var xf = layer.property('ADBE Transform Group');
        if (xf) {
          if (def.position) xf.property('ADBE Position').setValue(def.position);
          if (def.scale) xf.property('ADBE Scale').setValue(def.scale);
          if (typeof def.rotation === 'number') xf.property('ADBE Rotate Z').setValue(def.rotation);
          if (typeof def.opacity === 'number') xf.property('ADBE Opacity').setValue(def.opacity);
          var opKeys = def.keyframes && def.keyframes.opacity;
          if (opKeys && opKeys.length) {
            var opProp = xf.property('ADBE Opacity');
            for (var k = 0; k < opKeys.length; k++) {
              opProp.setValueAtTime(opKeys[k].t, opKeys[k].v * 100);
            }
          }
        }
        var blendMap = ${JSON.stringify(BLEND_TO_AE)};
        var bm = blendMap[String(def.blendMode || 'NORMAL').toLowerCase()];
        if (bm) { try { layer.blendingMode = eval(bm); } catch (e) {} }
      }
    }
    comp.openInViewer();
  } finally {
    app.endUndoGroup();
  }
})();
`;
}

export const AE_EXPORT_HELPER_JSX = `// Run inside After Effects to export the active composition as .aejson for Artmatic
(function () {
  var comp = app.project.activeItem;
  if (!(comp instanceof CompItem)) { alert('Please select a composition.'); return; }
  var out = {
    format: '${AE_FORMAT}',
    version: 1,
    comp: { name: comp.name, width: comp.width, height: comp.height, frameRate: comp.frameRate, duration: comp.duration },
    markers: [],
    layers: []
  };
  var mp = comp.markerProperty;
  for (var m = 1; m <= mp.numKeys; m++) {
    out.markers.push({ time: mp.keyTime(m), comment: mp.keyValue(m).comment });
  }
  for (var i = 1; i <= comp.numLayers; i++) {
    var l = comp.layer(i);
    var rec = {
      name: l.name,
      inPoint: l.inPoint,
      outPoint: l.outPoint,
      startTime: l.startTime,
      stretch: l.stretch,
      type: l instanceof TextLayer ? 'text' : (l.hasAudio && !l.hasVideo ? 'audio' : 'footage')
    };
    if (l.source && l.source.file) rec.mediaPath = l.source.file.fsName;
    if (l instanceof TextLayer) rec.text = l.property('ADBE Text Properties').property('ADBE Text Document').value.text;
    var xf = l.property('ADBE Transform Group');
    if (xf) {
      rec.position = xf.property('ADBE Position').value;
      rec.scale = xf.property('ADBE Scale').value;
      rec.rotation = xf.property('ADBE Rotate Z').value;
      rec.opacity = xf.property('ADBE Opacity').value;
    }
    out.layers.push(rec);
  }
  var f = File.saveDialog('Export .aejson for Artmatic', '*.aejson');
  if (!f) return;
  f.encoding = 'UTF-8';
  f.open('w');
  f.write(JSON.stringify(out, null, 2));
  f.close();
})();
`;

/* ---------------------------------------------------------- AEJSON 解析 */

export function parseAeJson(text) {
  const doc = typeof text === 'string' ? JSON.parse(text) : text;
  if (!doc || typeof doc !== 'object' || doc.format !== AE_FORMAT || !doc.comp) {
    throw new Error('Not a valid Artmatic After Effects (.aejson) file');
  }
  const w = Math.max(16, Math.round(Number(doc.comp.width) || 1920));
  const h = Math.max(16, Math.round(Number(doc.comp.height) || 1080));
  const fps = Math.max(1, Number(doc.comp.frameRate) || 30);
  const duration = Math.max(1, Number(doc.comp.duration) || 1);

  const markers = (doc.markers || [])
    .filter((m) => Number.isFinite(Number(m?.time)))
    .map((m) => ({ time: Math.max(0, Number(m.time)), comment: String(m.comment || 'Marker') }));

  const layers = (doc.layers || []).map((l) => {
    const start = Math.max(0, Number(l.inPoint) || 0);
    const end = Math.max(start + 1 / fps, Number(l.outPoint) || start + 1);
    const srcIn = l.srcIn !== undefined ? Math.max(0, Number(l.srcIn)) : Math.max(0, start - (Number(l.startTime) || start));
    const stretch = Number(l.stretch);
    const speed = Number.isFinite(stretch) && stretch > 0 ? Math.max(0.05, Math.min(100, 100 / stretch)) : 1;
    const pos = Array.isArray(l.position) ? l.position : [w / 2, h / 2];
    const scl = Array.isArray(l.scale) ? l.scale : [100, 100];
    const rotDeg = Number(l.rotation) || 0;
    const blendKey = String(l.blendMode || 'NORMAL').toUpperCase();
    return {
      name: String(l.name || 'Layer'),
      trackName: String(l.trackName || l.name || 'Layer'),
      type: l.type || 'solid',
      start,
      end,
      srcIn,
      speed,
      mediaPath: String(l.mediaPath || ''),
      mediaName: baseName(l.mediaPath || ''),
      color: Array.isArray(l.color) ? rgb01ToHex(l.color) : typeof l.color === 'string' ? l.color : '#000000',
      text: String(l.text || ''),
      blend: AE_TO_BLEND[blendKey] || 'normal',
      opacity: l.opacity !== undefined ? Math.max(0, Math.min(1, Number(l.opacity) / 100)) : 1,
      transform: {
        x: Number(pos[0]) / w,
        y: Number(pos[1]) / h,
        sx: (Number(scl[0]) || 100) / 100,
        sy: (Number(scl[1]) || 100) / 100,
        rot: (rotDeg * Math.PI) / 180,
      },
      gainDb: Number(l.gainDb) || 0,
      keyframes: l.keyframes || {},
    };
  });

  return {
    name: String(doc.comp.name || 'AE Comp'),
    fps,
    resolution: { w, h },
    duration,
    markers,
    layers,
  };
}

async function applyCurves(api, clipId, keyframes) {
  if (!keyframes || typeof keyframes !== 'object') return;
  for (const [param, keys] of Object.entries(keyframes)) {
    if (!Array.isArray(keys) || keys.length === 0) continue;
    await api.timeline.command('set_curve', {
      clipId,
      param,
      curve: { keys: keys.map((k) => ({ t: Number(k.t), v: Number(k.v) })) },
    });
  }
}

async function importAeJson(api, parsed) {
  const assetByBase = indexAssetsByBase(api);
  const pending = [];
  let imported = 0;

  await api.timeline.command('set_project', {
    name: parsed.name,
    fps: parsed.fps,
    resolution: parsed.resolution,
    duration: parsed.duration,
  });

  for (const layer of parsed.layers) {
    if (layer.type === 'adjustment') continue;
    const isAudio = layer.type === 'audio';
    const trAdded = await api.timeline.command('add_track', {
      kind: isAudio ? 'audio' : 'visual',
      name: layer.trackName,
    });
    const trackId = trAdded.trackId;

    if (isAudio) {
      const asset = layer.mediaName ? assetByBase.get(normKey(layer.mediaName)) : null;
      if (asset && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio !== false))) {
        const added = await api.timeline.command('add_clip', {
          trackId,
          kind: 'audio',
          start: layer.start,
          end: layer.end,
          label: layer.name,
          assetId: asset.id,
          srcIn: layer.srcIn,
        });
        if (layer.gainDb) await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { gainDb: layer.gainDb } });
        imported++;
      } else if (layer.mediaName) {
        pending.push({ ...layer, kind: 'audio', trackId, clipId: null });
      }
      continue;
    }

    let added;
    if (layer.type === 'solid') {
      added = await api.timeline.command('add_clip', {
        trackId,
        kind: 'solid',
        start: layer.start,
        end: layer.end,
        label: layer.name,
        color: layer.color,
        blend: layer.blend,
        opacity: layer.opacity,
        fit: 'stretch',
      });
    } else if (layer.type === 'text') {
      added = await api.timeline.command('add_clip', {
        trackId,
        kind: 'subtitle',
        start: layer.start,
        end: layer.end,
        label: layer.name,
        text: layer.text || 'Text',
        blend: layer.blend,
        opacity: layer.opacity,
      });
    } else {
      const asset = layer.mediaName ? assetByBase.get(normKey(layer.mediaName)) : null;
      if (asset && (asset.kind === 'video' || asset.kind === 'image')) {
        added = await api.timeline.command('add_clip', {
          trackId,
          kind: asset.kind,
          start: layer.start,
          end: layer.end,
          label: layer.name,
          assetId: asset.id,
          ...(asset.kind === 'video' ? { srcIn: layer.srcIn, speed: layer.speed } : {}),
          blend: layer.blend,
          opacity: layer.opacity,
        });
      } else {
        added = await api.timeline.command('add_clip', {
          trackId,
          kind: 'solid',
          start: layer.start,
          end: layer.end,
          label: layer.mediaName ? `[缺失] ${layer.mediaName}` : layer.name,
          color: MISSING_COLOR,
          blend: layer.blend,
          opacity: layer.opacity,
          fit: 'stretch',
        });
        if (layer.mediaName) pending.push({ ...layer, kind: 'visual', trackId, clipId: added.clipId });
      }
    }

    await api.timeline.command('set_clip_props', {
      clipId: added.clipId,
      patch: { transform: layer.transform },
    });
    await applyCurves(api, added.clipId, layer.keyframes);
    imported++;
  }

  for (const m of parsed.markers || []) {
    await api.timeline.command('edit_sections', { op: 'add', start: m.time, name: m.comment });
  }

  const prev = api.state.get(RELINK_STATE_KEY);
  api.state.set(RELINK_STATE_KEY, Array.isArray(prev) ? [...prev, ...pending] : pending);
  api.ui.notify(
    pending.length > 0 ? `AE 已导入 ${imported} 个图层，${pending.length} 处素材待重连` : `AE 已导入 ${imported} 个图层`,
    pending.length > 0 ? 'info' : 'success',
  );
  return { imported, missing: pending.length };
}

export async function relinkPending(api) {
  const list = Array.isArray(api.state.get(RELINK_STATE_KEY)) ? api.state.get(RELINK_STATE_KEY) : [];
  if (!list.length) return { relinked: 0, remaining: 0 };
  const assetByBase = indexAssetsByBase(api);
  const remaining = [];
  let relinked = 0;

  await api.transaction('重连 AE 缺失素材', async () => {
    for (const entry of list) {
      const asset = assetByBase.get(normKey(entry.mediaName));
      if (!asset) {
        remaining.push(entry);
        continue;
      }
      if (entry.kind === 'audio' && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio !== false))) {
        const added = await api.timeline.command('add_clip', {
          trackId: entry.trackId,
          kind: 'audio',
          start: entry.start,
          end: entry.end,
          label: entry.name || asset.name,
          assetId: asset.id,
          srcIn: entry.srcIn || 0,
        });
        if (entry.gainDb) await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { gainDb: entry.gainDb } });
        relinked++;
        continue;
      }
      if (entry.kind === 'visual' && (asset.kind === 'video' || asset.kind === 'image')) {
        if (entry.clipId) await api.timeline.command('remove_clip', { clipId: entry.clipId }).catch(() => {});
        const added = await api.timeline.command('add_clip', {
          trackId: entry.trackId,
          kind: asset.kind,
          start: entry.start,
          end: entry.end,
          label: entry.name || asset.name,
          assetId: asset.id,
          ...(asset.kind === 'video' ? { srcIn: entry.srcIn || 0, speed: entry.speed || 1 } : {}),
          blend: entry.blend || 'normal',
          opacity: entry.opacity ?? 1,
        });
        if (entry.transform) {
          await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { transform: entry.transform } });
        }
        await applyCurves(api, added.clipId, entry.keyframes);
        relinked++;
        continue;
      }
      remaining.push(entry);
    }
  });

  api.state.set(RELINK_STATE_KEY, remaining);
  api.ui.notify(`已重连 ${relinked} 处素材，剩余 ${remaining.length} 处`, relinked > 0 ? 'success' : 'info');
  return { relinked, remaining: remaining.length };
}

function mountRelinkPanel(el, api) {
  const render = () => {
    const list = Array.isArray(api.state.get(RELINK_STATE_KEY)) ? api.state.get(RELINK_STATE_KEY) : [];
    const theme = api.ui.theme();
    el.innerHTML = `
      <div style="font-family:var(--font-ui);font-size:var(--fs-xs);color:var(--text-primary);padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3);height:100%;box-sizing:border-box;">
        <div style="display:flex;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:var(--sp-2);">
          <span style="font-weight:600;">AE 缺失素材</span>
          <span style="color:var(--text-muted);">${list.length} 项 · ${theme.family}</span>
        </div>
        <div style="flex:1;overflow:auto;display:flex;flex-direction:column;gap:var(--sp-1);">
          ${
            list.length === 0
              ? '<div style="color:var(--text-muted);">当前没有待重连素材。</div>'
              : list
                  .map(
                    (it) =>
                      `<div style="padding:var(--sp-1) var(--sp-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);display:flex;justify-content:space-between;">
                        <span style="font-family:var(--font-mono);">${String(it.mediaName).replace(/[<>&]/g, '')}</span>
                        <span style="color:var(--text-muted);">${it.kind}</span>
                      </div>`,
                  )
                  .join('')
          }
        </div>
        <div style="display:flex;gap:var(--sp-2);">
          <button data-act="relink" style="flex:1;padding:var(--sp-1) var(--sp-2);border:1px solid var(--accent-border);border-radius:var(--radius-sm);background:var(--accent);color:var(--accent-on);cursor:pointer;">重连缺失素材</button>
          <button data-act="clear" style="padding:var(--sp-1) var(--sp-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);color:var(--text-secondary);cursor:pointer;">清空</button>
        </div>
      </div>
    `;
    const btn = el.querySelector('[data-act="relink"]');
    const clr = el.querySelector('[data-act="clear"]');
    if (btn) btn.onclick = () => void relinkPending(api).then(render);
    if (clr) clr.onclick = () => { api.state.set(RELINK_STATE_KEY, []); render(); };
  };
  render();
  const offP = api.on('project', render);
  const offT = api.on('theme', render);
  return () => { offP(); offT(); };
}

export const plugin = {
  format: 'artmatic-plugin',
  apiVersion: 5,
  id: 'example-after-effects',
  name: 'After Effects (.jsx / .aejson)',
  version: '1.0.0',
  license: 'Apache-2.0',
  permissions: ['timeline:write', 'typography:write', 'export:fs', 'import:file'],

  panels: [
    {
      id: 'relink-panel',
      name: 'AE 素材重连',
      icon: 'link',
      kind: 'float',
      width: 340,
      height: 360,
      render: mountRelinkPanel,
    },
  ],

  actions: [
    {
      id: 'relink',
      name: '重连缺失素材',
      desc: '按文件名将 AE 占位图层与音频恢复为当前素材池中的媒体。',
      params: [],
      run: (api) => relinkPending(api),
    },
  ],

  exporters: [
    {
      id: 'export-ae-jsx',
      name: 'After Effects (.jsx)',
      desc: '导出 ExtendScript 建层脚本；ZIP/目录模式同步输出素材、逐层排版 PNG、project.aejson 与回导脚本。',
      extensions: ['.jsx'],
      outputModes: ['file', 'zip', 'directory'],
      params: [
        { key: 'includeMedia', labelKey: '打包工程素材', type: 'checkbox', defaultValue: 1 },
        { key: 'bakeProcedural', labelKey: '烘焙生成式/3D 片段', type: 'checkbox', defaultValue: 0 },
        { key: 'bakeTypography', labelKey: '逐层烘焙排版元素', type: 'checkbox', defaultValue: 1 },
      ],
      preflight(api, args) {
        const snap = api.project.snapshot();
        if (!snap) return { warnings: [] };
        const { proc, typo } = countProceduralAndTypo(snap);
        const warnings = [];
        if (proc > 0) {
          warnings.push({
            code: 'procedural-clips',
            message: args.bakeProcedural
              ? `${proc} 个生成式/3D 片段将烘焙为静帧图层`
              : `${proc} 个生成式/3D 片段将降级为纯色图层`,
          });
        }
        const mediaIds = args.includeMedia ? collectReferencedMedia(snap) : [];
        return { warnings, estimatedFiles: 3 + mediaIds.length + (args.bakeProcedural ? proc : 0) + (args.bakeTypography ? typo : 0) };
      },
      async run(api, args, ctx) {
        const snap = api.project.snapshot();
        if (!snap) throw new Error('No active project');
        const bundle = ctx.output.mode !== 'file';
        const mediaMap = new Map();
        const bakedMap = new Map();
        const typoLayers = new Map();
        const mediaIds = bundle && args.includeMedia ? collectReferencedMedia(snap) : [];
        const stem = safeFileStem(snap.name);

        const entries = [];
        let extraFiles = 0;
        for (const assetId of mediaIds) {
          if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const meta = ctx.assets.meta(assetId);
          const blob = await ctx.assets.readBlob(assetId);
          if (meta && blob) {
            const rel = `media/${safeFileStem(meta.name)}`;
            mediaMap.set(assetId, rel);
            entries.push({ path: rel, data: blob });
            extraFiles++;
          }
        }

        if (bundle && (args.bakeProcedural || args.bakeTypography)) {
          for (const tr of snap.tracks || []) {
            if (tr.kind !== 'visual') continue;
            for (const c of tr.clips || []) {
              if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
              if (c.kind !== 'source') continue;
              const isProc = c.source.type === 'algo' || c.source.type === 'three' || c.source.type === 'layout';
              if (isProc && args.bakeProcedural) {
                const tMid = c.start + (c.end - c.start) * 0.5;
                const blob = await ctx.renderFrame(tMid, { onlyTrackId: tr.id, format: 'png' });
                const rel = `baked/${safeFileStem(c.id)}.png`;
                bakedMap.set(c.id, rel);
                entries.push({ path: rel, data: blob });
                extraFiles++;
              } else if (c.source.type === 'text' && args.bakeTypography) {
                const els = c.source.doc?.elements || [];
                const rendered = [];
                for (const el of els) {
                  const res = await ctx.typography.rasterizeElement(c.id, el.id, { t: 0, scale: 1 });
                  if (!res) continue;
                  const rel = `baked/${safeFileStem(c.id)}_${safeFileStem(el.id)}.png`;
                  entries.push({ path: rel, data: res.blob });
                  rendered.push({ id: el.id, path: rel, box: res.box });
                  extraFiles++;
                }
                if (rendered.length) typoLayers.set(c.id, rendered);
              }
            }
          }
        }

        const aeJson = serializeAeJson(snap, { mediaMap, bakedMap, typoLayers });
        const jsxBytes = new TextEncoder().encode(serializeAeJsx(aeJson));
        const mainPath = `${stem}.jsx`;

        if (ctx.output.mode === 'file') {
          await ctx.output.writeFile(mainPath, jsxBytes);
        } else {
          const aeJsonBytes = new TextEncoder().encode(JSON.stringify(aeJson, null, 2));
          const helperBytes = new TextEncoder().encode(AE_EXPORT_HELPER_JSX);
          entries.push(
            { path: mainPath, data: jsxBytes },
            { path: 'project.aejson', data: aeJsonBytes },
            { path: 'export-from-ae.jsx', data: helperBytes },
          );
          if (ctx.output.mode === 'zip') await ctx.output.writeZip(`${stem}.zip`, entries);
          else await ctx.output.writeDirectory(entries);
          extraFiles += 2;
        }
        ctx.reportProgress(1);
        return { files: 1 + extraFiles, bytes: jsxBytes.byteLength };
      },
    },
  ],

  importers: [
    {
      id: 'import-aejson',
      name: 'After Effects (.aejson)',
      desc: '导入 AE 合成快照（.aejson），映射图层、变换、不透明度关键帧与标记。',
      extensions: ['.aejson'],
      targetProject: true,
      params: [],
      async run(api, file) {
        return importAeJson(api, parseAeJson(await file.text()));
      },
    },
  ],
};
