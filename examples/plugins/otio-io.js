/**
 * example-otio-io — OpenTimelineIO (.otio) 导入 / 导出示例插件（API v5，零依赖单文件 ESM）。
 *
 * - 导入（targetProject: true）：支持标准 OTIO Timeline.1 / Stack.1 / Track.1 / Clip.2 / Gap.1 /
 *   Transition.1 / Marker.2 / ExternalReference.1 / MissingReference.1，并在 metadata.artmatic
 *   存在时无损还原 Artmatic 变换、混合模式、关键帧曲线、纯色/字幕与转场 ID。
 * - 缺失素材按 basename 自动匹配工程素材池；未匹配视觉片段生成 [缺失] 纯色占位片段，
 *   未匹配音频记录进插件私有状态，配合「重连缺失素材」动作/面板一键恢复。
 * - 导出支持 file / zip / directory，zip 与 directory 可打包 media/ 与烘焙 baked/ 静帧。
 */

const RELINK_STATE_KEY = 'pendingRelinks';
const MISSING_COLOR = '#2d3748';
const VALID_BLENDS = new Set([
  'normal', 'multiply', 'add', 'screen', 'overlay', 'difference', 'exclusion', 'subtract',
]);

function baseName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  try {
    if (/^file:\/\//i.test(s)) s = decodeURIComponent(s.replace(/^file:\/\//i, ''));
  } catch {
    /* keep raw */
  }
  const parts = s.split(/[\\/]/);
  return (parts[parts.length - 1] || '').trim();
}

function normKey(name) {
  return baseName(name).toLowerCase();
}

function safeFileStem(name) {
  const s = String(name || 'project').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return s || 'project';
}

function rationalTime(sec, fps) {
  const rate = fps > 0 ? fps : 30;
  return {
    OTIO_SCHEMA: 'RationalTime.1',
    rate,
    value: Math.round(sec * rate * 1000) / 1000,
  };
}

function timeRange(startSec, durationSec, fps) {
  return {
    OTIO_SCHEMA: 'TimeRange.1',
    start_time: rationalTime(Math.max(0, startSec), fps),
    duration: rationalTime(Math.max(0, durationSec), fps),
  };
}

function rtToSec(rt, fallbackFps = 30) {
  if (!rt || typeof rt !== 'object') return 0;
  const val = Number(rt.value);
  const rate = Number(rt.rate);
  if (!Number.isFinite(val)) return 0;
  const r = Number.isFinite(rate) && rate > 0 ? rate : fallbackFps;
  return val / r;
}

function clipTextSummary(clip) {
  if (clip.source?.type === 'subtitle') return clip.source.text || clip.label || '';
  if (clip.source?.type === 'text') {
    const els = clip.source.doc?.elements;
    if (Array.isArray(els)) {
      const texts = els.filter((e) => e?.type === 'text' && e.text).map((e) => e.text);
      if (texts.length) return texts.join('\n');
    }
  }
  return clip.label || '';
}

function mediaPathForAsset(asset, mediaMap) {
  if (mediaMap && mediaMap.has(asset.id)) return mediaMap.get(asset.id);
  return asset.name || `${asset.id}.bin`;
}

function indexAssetsByBase(api) {
  const map = new Map();
  for (const asset of api.assets.list()) {
    const key = normKey(asset.name);
    if (key && !map.has(key)) map.set(key, asset);
  }
  return map;
}

function extractCurve(curve) {
  if (!curve || !Array.isArray(curve.keys) || curve.keys.length === 0) return null;
  return {
    keys: curve.keys.map((k) => ({
      t: Number(k.t),
      v: Number(k.v),
      ...(k.interp ? { interp: k.interp } : {}),
    })),
  };
}

function hasProceduralVisual(project) {
  let count = 0;
  for (const tr of project.tracks || []) {
    if (tr.kind !== 'visual') continue;
    for (const c of tr.clips || []) {
      if (c.kind === 'source' && (c.source.type === 'algo' || c.source.type === 'three' || c.source.type === 'layout')) {
        count++;
      }
    }
  }
  return count;
}

function countTypographyClips(project) {
  let count = 0;
  for (const tr of project.tracks || []) {
    if (tr.kind !== 'visual') continue;
    for (const c of tr.clips || []) {
      if (c.kind === 'source' && c.source.type === 'text') count++;
    }
  }
  return count;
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

export function serializeOtio(project, opts = {}) {
  const fps = project.fps > 0 ? project.fps : 30;
  const assets = project.assets || {};
  const mediaMap = opts.mediaMap || new Map();
  const bakedMap = opts.bakedMap || new Map();
  const markers = (project.sections || []).map((s) => ({
    OTIO_SCHEMA: 'Marker.2',
    name: s.name || '',
    color: s.color || 'GREEN',
    marked_range: timeRange(s.start || 0, 0, fps),
    metadata: s.color ? { artmatic: { color: s.color } } : {},
  }));

  const otioTracks = [];
  for (const track of project.tracks || []) {
    const kind = track.kind === 'audio' ? 'Audio' : 'Video';
    const sorted = [...(track.clips || [])].sort((a, b) => a.start - b.start);
    const children = [];
    let cursor = 0;

    for (const clip of sorted) {
      if (clip.kind === 'effect') continue;
      if (clip.start > cursor + 1e-4) {
        children.push({
          OTIO_SCHEMA: 'Gap.1',
          name: '',
          source_range: timeRange(0, clip.start - cursor, fps),
          effects: [],
          markers: [],
          metadata: {},
        });
      }

      const dur = Math.max(1 / fps, clip.end - clip.start);
      let mediaRef = {
        OTIO_SCHEMA: 'MissingReference.1',
        name: clip.label || '',
        available_range: timeRange(0, dur, fps),
        metadata: {},
      };
      const artMeta = {
        clipKind: clip.kind,
        fadeSec: clip.fadeSec || 0,
      };
      if (clip.curves && Object.keys(clip.curves).length > 0) {
        const clean = {};
        for (const [k, v] of Object.entries(clip.curves)) {
          const ex = extractCurve(v);
          if (ex) clean[k] = ex;
        }
        if (Object.keys(clean).length) artMeta.curves = clean;
      }

      if (clip.kind === 'audio') {
        const asset = assets[clip.assetId];
        artMeta.srcIn = clip.srcIn || 0;
        if (clip.gainDb) artMeta.gainDb = clip.gainDb;
        if (clip.fadeIn) artMeta.fadeIn = clip.fadeIn;
        if (clip.fadeOut) artMeta.fadeOut = clip.fadeOut;
        if (asset) {
          mediaRef = {
            OTIO_SCHEMA: 'ExternalReference.1',
            name: asset.name,
            target_url: mediaPathForAsset(asset, mediaMap),
            available_range: timeRange(0, asset.durationSec ?? dur, fps),
            metadata: { artmatic: { kind: asset.kind, assetId: asset.id } },
          };
        }
        children.push({
          OTIO_SCHEMA: 'Clip.2',
          name: clip.label || asset?.name || 'Audio',
          media_references: { DEFAULT_MEDIA: mediaRef },
          active_media_reference_key: 'DEFAULT_MEDIA',
          source_range: timeRange(clip.srcIn || 0, dur, fps),
          effects: [],
          markers: [],
          metadata: { artmatic: artMeta },
        });
      } else if (clip.kind === 'source') {
        if (clip.transitionIn && children.length > 0) {
          const tDur = Math.max(1 / fps, clip.transitionIn.duration || 0.5);
          children.push({
            OTIO_SCHEMA: 'Transition.1',
            name: clip.transitionIn.defId || 'SMPTE_Dissolve',
            transition_type: 'SMPTE_Dissolve',
            in_offset: rationalTime(tDur / 2, fps),
            out_offset: rationalTime(tDur / 2, fps),
            metadata: {
              artmatic: { defId: clip.transitionIn.defId, side: 'in', duration: tDur },
            },
          });
        }
        artMeta.sourceType = clip.source.type;
        artMeta.blend = clip.blend || 'normal';
        artMeta.opacity = clip.opacity ?? 1;
        artMeta.fit = clip.fit || 'contain';
        artMeta.transform = clip.transform || { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 };

        let srcIn = 0;
        let speed = 1;
        if (clip.source.type === 'video' || clip.source.type === 'image') {
          const asset = assets[clip.source.assetId];
          srcIn = clip.source.type === 'video' ? clip.source.srcIn || 0 : 0;
          speed = clip.source.type === 'video' ? clip.source.speed || 1 : 1;
          artMeta.speed = speed;
          if (asset) {
            mediaRef = {
              OTIO_SCHEMA: 'ExternalReference.1',
              name: asset.name,
              target_url: mediaPathForAsset(asset, mediaMap),
              available_range: timeRange(0, asset.durationSec ?? dur, fps),
              metadata: { artmatic: { kind: asset.kind, assetId: asset.id } },
            };
          }
        } else if (clip.source.type === 'solid') {
          artMeta.color = clip.source.color || '#000000';
        } else if (clip.source.type === 'subtitle' || clip.source.type === 'text') {
          artMeta.text = clipTextSummary(clip);
          if (bakedMap.has(clip.id)) {
            mediaRef = {
              OTIO_SCHEMA: 'ExternalReference.1',
              name: baseName(bakedMap.get(clip.id)),
              target_url: bakedMap.get(clip.id),
              available_range: timeRange(0, dur, fps),
              metadata: { artmatic: { kind: 'image', baked: true } },
            };
          }
        } else if (bakedMap.has(clip.id)) {
          mediaRef = {
            OTIO_SCHEMA: 'ExternalReference.1',
            name: baseName(bakedMap.get(clip.id)),
            target_url: bakedMap.get(clip.id),
            available_range: timeRange(0, dur, fps),
            metadata: { artmatic: { kind: 'image', baked: true } },
          };
        }

        const effects = [];
        if (Math.abs(speed - 1) > 1e-4) {
          effects.push({
            OTIO_SCHEMA: 'LinearTimeWarp.1',
            name: 'TimeWarp',
            effect_name: 'TimeWarp',
            time_scalar: speed,
            metadata: {},
          });
        }

        children.push({
          OTIO_SCHEMA: 'Clip.2',
          name: clip.label || clip.source.type,
          media_references: { DEFAULT_MEDIA: mediaRef },
          active_media_reference_key: 'DEFAULT_MEDIA',
          source_range: timeRange(srcIn, dur * speed, fps),
          effects,
          markers: [],
          metadata: { artmatic: artMeta },
        });

        if (clip.transitionOut) {
          const tDur = Math.max(1 / fps, clip.transitionOut.duration || 0.5);
          children.push({
            OTIO_SCHEMA: 'Transition.1',
            name: clip.transitionOut.defId || 'SMPTE_Dissolve',
            transition_type: 'SMPTE_Dissolve',
            in_offset: rationalTime(tDur / 2, fps),
            out_offset: rationalTime(tDur / 2, fps),
            metadata: {
              artmatic: { defId: clip.transitionOut.defId, side: 'out', duration: tDur },
            },
          });
        }
      }

      cursor = Math.max(cursor, clip.end);
    }

    otioTracks.push({
      OTIO_SCHEMA: 'Track.1',
      name: track.name || kind,
      kind,
      source_range: null,
      effects: [],
      markers: [],
      children,
      metadata: { artmatic: { enabled: track.enabled !== false } },
    });
  }

  return {
    OTIO_SCHEMA: 'Timeline.1',
    name: project.name || 'Artmatic Timeline',
    global_start_time: rationalTime(0, fps),
    metadata: {
      artmatic: {
        fps,
        resolution: project.resolution || { w: 1920, h: 1080 },
        duration: project.duration || 0,
      },
    },
    tracks: {
      OTIO_SCHEMA: 'Stack.1',
      name: 'tracks',
      source_range: null,
      effects: [],
      markers,
      children: otioTracks,
      metadata: {},
    },
  };
}

export function parseOtio(text, opts = {}) {
  const doc = typeof text === 'string' ? JSON.parse(text) : text;
  if (!doc || typeof doc !== 'object' || !String(doc.OTIO_SCHEMA || '').startsWith('Timeline.')) {
    throw new Error('Not a valid OpenTimelineIO Timeline document');
  }
  const artRoot = doc.metadata?.artmatic || {};
  const stack = doc.tracks || {};

  // 当 global_start_time 缺失（如 Kdenlive 导出为 null）时，从轨道或首个片段的 source_range.rate 推断帧率
  let inferredRate = 0;
  if (!(Number(artRoot.fps) > 0) && !(Number(doc.global_start_time?.rate) > 0)) {
    for (const t of stack.children || []) {
      const trRate = Number(t?.source_range?.duration?.rate || t?.source_range?.start_time?.rate || 0);
      if (trRate > 0) {
        inferredRate = trRate;
        break;
      }
      for (const item of t?.children || []) {
        const cr = Number(item?.source_range?.duration?.rate || item?.source_range?.start_time?.rate || 0);
        if (cr > 0) {
          inferredRate = cr;
          break;
        }
      }
      if (inferredRate > 0) break;
    }
  }

  const fps =
    Number(artRoot.fps) > 0
      ? Number(artRoot.fps)
      : Number(doc.global_start_time?.rate) > 0
        ? Number(doc.global_start_time.rate)
        : inferredRate > 0
          ? inferredRate
          : 30;
  const resolution =
    artRoot.resolution?.w > 0 && artRoot.resolution?.h > 0
      ? { w: Math.round(artRoot.resolution.w), h: Math.round(artRoot.resolution.h) }
      : { w: 1920, h: 1080 };

  const markers = (stack.markers || [])
    .filter((m) => m && m.marked_range?.start_time)
    .map((m) => ({
      name: String(m.name || 'Marker'),
      start: Math.max(0, rtToSec(m.marked_range.start_time, fps)),
    }));

  const tracks = [];
  let maxEnd = Number(artRoot.duration) > 0 ? Number(artRoot.duration) : 0;

  for (const t of stack.children || []) {
    if (!t || !String(t.OTIO_SCHEMA || '').startsWith('Track.')) continue;
    const isAudio = String(t.kind || '').toLowerCase() === 'audio';
    const clips = [];
    const transitions = [];
    let cursor = 0;

    for (const item of t.children || []) {
      const schema = String(item?.OTIO_SCHEMA || '');
      if (schema.startsWith('Gap.')) {
        const dur = item.source_range?.duration ? rtToSec(item.source_range.duration, fps) : 0;
        cursor += Math.max(0, dur);
        continue;
      }
      if (schema.startsWith('Transition.')) {
        const tMeta = item.metadata?.artmatic || {};
        const dur =
          Number(tMeta.duration) > 0
            ? Number(tMeta.duration)
            : rtToSec(item.in_offset, fps) + rtToSec(item.out_offset, fps);
        transitions.push({
          afterIndex: clips.length - 1,
          defId: String(tMeta.defId || 'fade'),
          side: tMeta.side === 'in' ? 'in' : 'out',
          duration: Math.max(0.05, dur || 0.5),
        });
        continue;
      }
      if (!schema.startsWith('Clip.')) continue;

      const meta = item.metadata?.artmatic || {};
      const sr = item.source_range || {};
      const srcIn = sr.start_time ? Math.max(0, rtToSec(sr.start_time, fps)) : 0;
      let speed = Number(meta.speed) > 0 ? Number(meta.speed) : 1;
      for (const ef of item.effects || []) {
        if (String(ef?.OTIO_SCHEMA || '').startsWith('LinearTimeWarp.') && Number(ef.time_scalar) > 0) {
          speed = Number(ef.time_scalar);
        }
      }
      const rawDur = sr.duration ? rtToSec(sr.duration, fps) : 1;
      const dur = Math.max(1 / fps, rawDur / speed);
      const start = cursor;
      const end = start + dur;
      cursor = end;
      if (end > maxEnd) maxEnd = end;

      const activeKey = item.active_media_reference_key || 'DEFAULT_MEDIA';
      const ref = item.media_references?.[activeKey] || item.media_reference || null;
      const targetUrl =
        ref && String(ref.OTIO_SCHEMA || '').startsWith('ExternalReference.')
          ? String(ref.target_url || '')
          : '';
      const refName =
        ref && String(ref.OTIO_SCHEMA || '').startsWith('ExternalReference.')
          ? baseName(targetUrl || ref.name || '')
          : '';

      clips.push({
        label: String(item.name || refName || 'Clip'),
        start,
        end,
        srcIn,
        speed,
        sourceType: meta.sourceType || (isAudio ? 'audio' : targetUrl ? 'video' : 'solid'),
        targetUrl,
        mediaName: refName,
        mediaKind: ref?.metadata?.artmatic?.kind || (isAudio ? 'audio' : 'video'),
        color: meta.color || '#000000',
        text: typeof meta.text === 'string' ? meta.text : '',
        blend: VALID_BLENDS.has(meta.blend) ? meta.blend : 'normal',
        opacity: Number.isFinite(Number(meta.opacity)) ? Math.max(0, Math.min(1, Number(meta.opacity))) : 1,
        fit: meta.fit === 'cover' || meta.fit === 'stretch' ? meta.fit : 'contain',
        transform: meta.transform || null,
        fadeSec: Number(meta.fadeSec) > 0 ? Number(meta.fadeSec) : 0,
        gainDb: Number(meta.gainDb) || 0,
        fadeIn: Number(meta.fadeIn) || 0,
        fadeOut: Number(meta.fadeOut) || 0,
        curves: meta.curves || null,
      });
    }

    tracks.push({
      name: String(t.name || (isAudio ? 'Audio' : 'Video')),
      kind: isAudio ? 'audio' : 'visual',
      clips,
      transitions,
    });
  }

  const nonEmptyTracks = tracks.filter((t) => t.clips.length > 0);
  const finalTracks = nonEmptyTracks.length > 0 ? nonEmptyTracks : tracks;
  const fallbackName = typeof opts.fallbackName === 'string' ? opts.fallbackName.replace(/\.otio$/i, '').trim() : '';

  return {
    name: String(doc.name || '').trim() || fallbackName || 'OTIO Timeline',
    fps,
    resolution,
    duration: Math.max(1, maxEnd),
    markers,
    tracks: finalTracks,
  };
}

async function applyClipCurves(api, clipId, curves) {
  if (!curves || typeof curves !== 'object') return;
  for (const [param, curve] of Object.entries(curves)) {
    if (!curve || !Array.isArray(curve.keys) || curve.keys.length === 0) continue;
    await api.timeline.command('set_curve', { clipId, param, curve });
  }
}

async function importParsedTimeline(api, parsed) {
  const assetByBase = indexAssetsByBase(api);
  const pending = [];
  let importedCount = 0;

  await api.timeline.command('set_project', {
    name: parsed.name,
    fps: parsed.fps,
    resolution: parsed.resolution,
    duration: parsed.duration,
  });

  for (const trackSpec of parsed.tracks) {
    const addedTrack = await api.timeline.command('add_track', {
      kind: trackSpec.kind,
      name: trackSpec.name,
    });
    const trackId = addedTrack.trackId;
    const clipIds = [];

    for (const c of trackSpec.clips) {
      if (trackSpec.kind === 'audio') {
        const asset = c.mediaName ? assetByBase.get(normKey(c.mediaName)) : null;
        if (asset && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio !== false))) {
          const added = await api.timeline.command('add_clip', {
            trackId,
            kind: 'audio',
            start: c.start,
            end: c.end,
            label: c.label,
            assetId: asset.id,
            srcIn: c.srcIn,
            fadeSec: c.fadeSec,
          });
          const clipId = added.clipId;
          clipIds.push(clipId);
          const patch = {};
          if (c.gainDb) patch.gainDb = c.gainDb;
          if (c.fadeIn) patch.fadeIn = c.fadeIn;
          if (c.fadeOut) patch.fadeOut = c.fadeOut;
          if (Object.keys(patch).length) {
            await api.timeline.command('set_clip_props', { clipId, patch });
          }
          await applyClipCurves(api, clipId, c.curves);
          importedCount++;
        } else {
          clipIds.push(null);
          if (c.mediaName) {
            pending.push({
              kind: 'audio',
              trackId,
              trackName: trackSpec.name,
              clipId: null,
              mediaName: c.mediaName,
              targetUrl: c.targetUrl,
              label: c.label,
              start: c.start,
              end: c.end,
              srcIn: c.srcIn,
              speed: c.speed,
              fadeSec: c.fadeSec,
              gainDb: c.gainDb,
              fadeIn: c.fadeIn,
              fadeOut: c.fadeOut,
              curves: c.curves,
            });
          }
        }
        continue;
      }

      let added;
      if (c.sourceType === 'solid' && !c.mediaName) {
        added = await api.timeline.command('add_clip', {
          trackId,
          kind: 'solid',
          start: c.start,
          end: c.end,
          label: c.label,
          color: c.color || '#000000',
          blend: c.blend,
          opacity: c.opacity,
          fit: 'stretch',
          fadeSec: c.fadeSec,
        });
      } else if ((c.sourceType === 'subtitle' || c.sourceType === 'text') && c.text && !c.mediaName) {
        added = await api.timeline.command('add_clip', {
          trackId,
          kind: 'subtitle',
          start: c.start,
          end: c.end,
          label: c.label,
          text: c.text,
          blend: c.blend,
          opacity: c.opacity,
          fadeSec: c.fadeSec,
        });
      } else {
        const asset = c.mediaName ? assetByBase.get(normKey(c.mediaName)) : null;
        if (asset && (asset.kind === 'video' || asset.kind === 'image')) {
          added = await api.timeline.command('add_clip', {
            trackId,
            kind: asset.kind,
            start: c.start,
            end: c.end,
            label: c.label,
            assetId: asset.id,
            ...(asset.kind === 'video' ? { srcIn: c.srcIn, speed: c.speed } : {}),
            blend: c.blend,
            opacity: c.opacity,
            fit: c.fit,
            fadeSec: c.fadeSec,
          });
        } else {
          const phLabel = c.mediaName ? `[缺失] ${c.mediaName}` : c.label;
          added = await api.timeline.command('add_clip', {
            trackId,
            kind: 'solid',
            start: c.start,
            end: c.end,
            label: phLabel,
            color: MISSING_COLOR,
            blend: c.blend,
            opacity: c.opacity,
            fit: 'stretch',
            fadeSec: c.fadeSec,
          });
          if (c.mediaName) {
            pending.push({
              kind: 'visual',
              trackId,
              trackName: trackSpec.name,
              clipId: added.clipId,
              mediaName: c.mediaName,
              targetUrl: c.targetUrl,
              label: c.label,
              start: c.start,
              end: c.end,
              srcIn: c.srcIn,
              speed: c.speed,
              fadeSec: c.fadeSec,
              blend: c.blend,
              opacity: c.opacity,
              fit: c.fit,
              transform: c.transform,
              curves: c.curves,
            });
          }
        }
      }

      const clipId = added.clipId;
      clipIds.push(clipId);
      if (c.transform) {
        await api.timeline.command('set_clip_props', {
          clipId,
          patch: { transform: c.transform },
        });
      }
      await applyClipCurves(api, clipId, c.curves);
      importedCount++;
    }

    for (const tr of trackSpec.transitions || []) {
      const targetIdx = tr.side === 'in' ? tr.afterIndex + 1 : tr.afterIndex;
      const clipId = clipIds[targetIdx];
      if (!clipId) continue;
      try {
        await api.timeline.command('set_transition', {
          clipId,
          defId: tr.defId,
          duration: tr.duration,
          side: tr.side,
        });
      } catch (err) {
        api.log('skip transition', tr.defId, String(err));
      }
    }
  }

  for (const m of parsed.markers || []) {
    await api.timeline.command('edit_sections', {
      op: 'add',
      start: m.start,
      name: m.name,
    });
  }

  const prev = api.state.get(RELINK_STATE_KEY);
  const next = Array.isArray(prev) ? [...prev, ...pending] : pending;
  api.state.set(RELINK_STATE_KEY, next);

  const missingCount = pending.length;
  api.ui.notify(
    missingCount > 0
      ? `OTIO 已导入 ${importedCount} 个片段，${missingCount} 处素材待重连`
      : `OTIO 已导入 ${importedCount} 个片段`,
    missingCount > 0 ? 'info' : 'success',
  );
  return { imported: importedCount, missing: missingCount };
}

export async function relinkPending(api) {
  const raw = api.state.get(RELINK_STATE_KEY);
  const list = Array.isArray(raw) ? raw : [];
  if (!list.length) return { relinked: 0, remaining: 0 };

  const assetByBase = indexAssetsByBase(api);
  const remaining = [];
  let relinked = 0;

  await api.transaction('重连缺失素材', async () => {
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
          label: entry.label || asset.name,
          assetId: asset.id,
          srcIn: entry.srcIn || 0,
          fadeSec: entry.fadeSec || 0,
        });
        const patch = {};
        if (entry.gainDb) patch.gainDb = entry.gainDb;
        if (entry.fadeIn) patch.fadeIn = entry.fadeIn;
        if (entry.fadeOut) patch.fadeOut = entry.fadeOut;
        if (Object.keys(patch).length) {
          await api.timeline.command('set_clip_props', { clipId: added.clipId, patch });
        }
        await applyClipCurves(api, added.clipId, entry.curves);
        relinked++;
        continue;
      }
      if (entry.kind === 'visual' && (asset.kind === 'video' || asset.kind === 'image')) {
        if (entry.clipId) {
          try {
            await api.timeline.command('remove_clip', { clipId: entry.clipId });
          } catch {
            /* placeholder may already have been deleted */
          }
        }
        const added = await api.timeline.command('add_clip', {
          trackId: entry.trackId,
          kind: asset.kind,
          start: entry.start,
          end: entry.end,
          label: entry.label || asset.name,
          assetId: asset.id,
          ...(asset.kind === 'video' ? { srcIn: entry.srcIn || 0, speed: entry.speed || 1 } : {}),
          blend: entry.blend || 'normal',
          opacity: entry.opacity ?? 1,
          fit: entry.fit || 'contain',
          fadeSec: entry.fadeSec || 0,
        });
        if (entry.transform) {
          await api.timeline.command('set_clip_props', {
            clipId: added.clipId,
            patch: { transform: entry.transform },
          });
        }
        await applyClipCurves(api, added.clipId, entry.curves);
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

function mountRelinkPanel(el, api, title) {
  const render = () => {
    const raw = api.state.get(RELINK_STATE_KEY);
    const list = Array.isArray(raw) ? raw : [];
    const theme = api.ui.theme();
    el.innerHTML = `
      <div style="font-family:var(--font-ui);font-size:var(--fs-xs);color:var(--text-primary);padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3);height:100%;box-sizing:border-box;">
        <div style="display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--border);padding-bottom:var(--sp-2);">
          <span style="font-weight:600;">${title}</span>
          <span style="color:var(--text-muted);">${list.length} 项待重连 · ${theme.family}</span>
        </div>
        <div style="flex:1;overflow:auto;display:flex;flex-direction:column;gap:var(--sp-1);">
          ${
            list.length === 0
              ? '<div style="color:var(--text-muted);">当前没有待重连的缺失素材。</div>'
              : list
                  .map(
                    (it) =>
                      `<div style="padding:var(--sp-1) var(--sp-2);border:1px solid var(--border);border-radius:var(--radius-sm);background:var(--surface-2);display:flex;justify-content:space-between;gap:var(--sp-2);">
                        <span style="font-family:var(--font-mono);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${String(it.mediaName).replace(/[<>&]/g, '')}</span>
                        <span style="color:var(--text-muted);flex-shrink:0;">${it.kind}</span>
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
    const btnRelink = el.querySelector('[data-act="relink"]');
    const btnClear = el.querySelector('[data-act="clear"]');
    if (btnRelink) btnRelink.onclick = () => void relinkPending(api).then(render);
    if (btnClear)
      btnClear.onclick = () => {
        api.state.set(RELINK_STATE_KEY, []);
        render();
      };
  };
  render();
  const offProj = api.on('project', render);
  const offTheme = api.on('theme', render);
  return () => {
    offProj();
    offTheme();
  };
}

export const plugin = {
  format: 'artmatic-plugin',
  apiVersion: 5,
  id: 'example-otio-io',
  name: 'OpenTimelineIO 导入/导出',
  version: '1.0.0',
  license: 'Apache-2.0',
  permissions: ['timeline:write', 'typography:write', 'export:fs', 'import:file'],

  panels: [
    {
      id: 'relink-panel',
      name: 'OTIO 素材重连',
      icon: 'link',
      kind: 'float',
      width: 340,
      height: 360,
      render: (el, api) => mountRelinkPanel(el, api, 'OTIO 缺失素材'),
    },
  ],

  actions: [
    {
      id: 'relink',
      name: '重连缺失素材',
      desc: '按文件名将待重连的 OTIO 占位片段或音频恢复为当前素材池中的媒体。',
      params: [],
      run: (api) => relinkPending(api),
    },
  ],

  exporters: [
    {
      id: 'export-otio',
      name: 'OpenTimelineIO (.otio)',
      desc: '导出标准 OTIO 时间轴；ZIP/目录模式可打包工程素材并烘焙生成式与排版静帧。',
      extensions: ['.otio'],
      outputModes: ['file', 'zip', 'directory'],
      params: [
        { key: 'includeMedia', labelKey: '打包工程素材', type: 'checkbox', defaultValue: 1 },
        { key: 'bakeProcedural', labelKey: '烘焙生成式/3D 片段', type: 'checkbox', defaultValue: 0 },
        { key: 'bakeTypography', labelKey: '烘焙排版静帧', type: 'checkbox', defaultValue: 0 },
      ],
      preflight(api, args) {
        const snap = api.project.snapshot();
        if (!snap) return { warnings: [] };
        const warnings = [];
        const proc = hasProceduralVisual(snap);
        if (proc > 0) {
          warnings.push({
            code: 'procedural-clips',
            message: args.bakeProcedural
              ? `${proc} 个生成式/3D 片段将烘焙为静帧`
              : `${proc} 个生成式/3D 片段无法在 OTIO 中直译（仅保留引用占位）`,
          });
        }
        const mediaIds = args.includeMedia ? collectReferencedMedia(snap) : [];
        const typo = args.bakeTypography ? countTypographyClips(snap) : 0;
        return {
          warnings,
          estimatedFiles: 1 + mediaIds.length + (args.bakeProcedural ? proc : 0) + typo,
        };
      },
      async run(api, args, ctx) {
        const snap = api.project.snapshot();
        if (!snap) throw new Error('No active project');
        const bundle = ctx.output.mode !== 'file';
        const mediaMap = new Map();
        const bakedMap = new Map();
        const stem = safeFileStem(snap.name);
        const mediaIds = bundle && args.includeMedia ? collectReferencedMedia(snap) : [];
        const bakeItems = [];

        if (bundle && (args.bakeProcedural || args.bakeTypography)) {
          for (const tr of snap.tracks || []) {
            if (tr.kind !== 'visual') continue;
            for (const c of tr.clips || []) {
              if (c.kind !== 'source') continue;
              const isProc = c.source.type === 'algo' || c.source.type === 'three' || c.source.type === 'layout';
              const isTypo = c.source.type === 'text';
              if ((isProc && args.bakeProcedural) || (isTypo && args.bakeTypography)) {
                bakeItems.push({ clip: c, trackId: tr.id });
              }
            }
          }
        }

        const totalSteps = 1 + mediaIds.length + bakeItems.length;
        const entries = [];
        let step = 0;

        for (const assetId of mediaIds) {
          if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const meta = ctx.assets.meta(assetId);
          const blob = await ctx.assets.readBlob(assetId);
          if (meta && blob) {
            const rel = `media/${safeFileStem(meta.name)}`;
            mediaMap.set(assetId, rel);
            entries.push({ path: rel, data: blob });
          }
          ctx.reportProgress(++step / totalSteps);
        }

        for (const item of bakeItems) {
          if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const tMid = item.clip.start + (item.clip.end - item.clip.start) * 0.5;
          const blob = await ctx.renderFrame(tMid, { onlyTrackId: item.trackId, format: 'png' });
          const rel = `baked/${safeFileStem(item.clip.id)}.png`;
          bakedMap.set(item.clip.id, rel);
          entries.push({ path: rel, data: blob });
          ctx.reportProgress(++step / totalSteps);
        }

        const json = JSON.stringify(serializeOtio(snap, { mediaMap, bakedMap }), null, 2);
        const bytes = new TextEncoder().encode(json);
        const mainPath = `${stem}.otio`;
        if (ctx.output.mode === 'file') {
          await ctx.output.writeFile(mainPath, bytes);
        } else {
          entries.push({ path: mainPath, data: bytes });
          if (ctx.output.mode === 'zip') await ctx.output.writeZip(`${stem}.zip`, entries);
          else await ctx.output.writeDirectory(entries);
        }
        ctx.reportProgress(1);
        return { files: 1 + mediaMap.size + bakedMap.size, bytes: bytes.byteLength };
      },
    },
  ],

  importers: [
    {
      id: 'import-otio',
      name: 'OpenTimelineIO (.otio)',
      desc: '导入标准 OTIO 时间轴，保留片段、曲线、转场与标记，并记录缺失素材供一键重连。',
      extensions: ['.otio'],
      targetProject: true,
      params: [],
      async run(api, file) {
        const text = await file.text();
        const parsed = parseOtio(text, { fallbackName: file?.name || '' });
        return importParsedTimeline(api, parsed);
      },
    },
  ],
};
