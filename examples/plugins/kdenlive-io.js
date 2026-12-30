/**
 * example-kdenlive-io — Kdenlive (.kdenlive / MLT XML) 导入 / 导出示例插件（API v5，零依赖单文件 ESM）。
 *
 * 内置轻量级纯 JS XML 解析/序列化器，不依赖 DOMParser（Node 单测与浏览器同路径）。
 * - 导入（targetProject: true）：解析 profile、producer/chain（含 color / kdenlivetitle）、
 *   playlist（blank / entry）、tractor/multitrack、mix/dissolve 转场与 guides 标记。
 * - 导出支持 file / zip / directory，zip 与 directory 可打包 media/ 与烘焙 baked/ 静帧。
 */

const RELINK_STATE_KEY = 'pendingRelinks';
const MISSING_COLOR = '#2d3748';
const VALID_BLENDS = new Set([
  'normal', 'multiply', 'add', 'screen', 'overlay', 'difference', 'exclusion', 'subtract',
]);

/* ---------------------------------------------------------- 轻量 XML 工具 */

function xmlEscape(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function xmlUnescape(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function parseAttrs(str) {
  const attrs = {};
  const re = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(str))) {
    attrs[m[1]] = xmlUnescape(m[2] !== undefined ? m[2] : m[3] || '');
  }
  return attrs;
}

export function parseXml(xml) {
  const src = String(xml || '').replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const root = { tag: '#root', attrs: {}, children: [], text: '' };
  const stack = [root];
  const re = /<\/?([A-Za-z_:][\w:.-]*)([^<>]*?)(\/?)>/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    const rawText = src.slice(last, m.index);
    if (rawText) stack[stack.length - 1].text += xmlUnescape(rawText);
    last = m.index + m[0].length;

    const isClose = m[0].startsWith('</');
    const tag = m[1];
    const attrStr = m[2] || '';
    const selfClose = m[3] === '/';

    if (isClose) {
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped.tag === tag) break;
      }
      continue;
    }

    const node = { tag, attrs: parseAttrs(attrStr), children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0] || root;
}

function findChildren(node, tag) {
  return (node?.children || []).filter((c) => c.tag === tag);
}

function getProps(node) {
  const out = {};
  for (const p of findChildren(node, 'property')) {
    if (p.attrs?.name) out[p.attrs.name] = p.text;
  }
  return out;
}

/* ---------------------------------------------------------- 时间与路径 */

function baseName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let s = raw.trim();
  try {
    if (/^file:\/\//i.test(s)) s = decodeURIComponent(s.replace(/^file:\/\//i, ''));
  } catch {
    /* ignore */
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

function secToFrames(sec, fps) {
  return Math.max(0, Math.round(sec * fps));
}

function mltTimeToSec(v, fps) {
  if (v === undefined || v === null || v === '') return 0;
  const s = String(v).trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Math.max(0, Number(s) / fps);
  const m = /^(\d+):(\d+):(\d+(?:[.,]\d+)?)$/.exec(s);
  if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3].replace(',', '.'));
  return 0;
}

function mltColorToHex(c) {
  const s = String(c || '').trim();
  if (/^#[0-9a-f]{6}$/i.test(s)) return s.toLowerCase();
  if (/^0x[0-9a-f]{8}$/i.test(s)) return `#${s.slice(2, 8).toLowerCase()}`;
  return '#000000';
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

/* ---------------------------------------------------------- 导出序列化 */

export function serializeKdenlive(project, opts = {}) {
  const fps = Math.max(1, Math.round(project.fps || 30));
  const w = project.resolution?.w || 1920;
  const h = project.resolution?.h || 1080;
  const assets = project.assets || {};
  const mediaMap = opts.mediaMap || new Map();
  const bakedMap = opts.bakedMap || new Map();

  const producers = [];
  const playlists = [];
  const trackRefs = [];
  const transitions = [];
  let prodIdx = 1;

  const guides = (project.sections || []).map((s) => ({
    pos: secToFrames(s.start || 0, fps),
    comment: s.name || 'Guide',
    type: 0,
  }));

  let trackNum = 0;
  for (const track of project.tracks || []) {
    const pid = `playlist${trackNum++}`;
    const isAudio = track.kind === 'audio';
    const entries = [];
    let cursor = 0;
    const sorted = [...(track.clips || [])].sort((a, b) => a.start - b.start);

    for (const clip of sorted) {
      if (clip.kind === 'effect') continue;
      const startF = secToFrames(clip.start, fps);
      const endF = Math.max(startF + 1, secToFrames(clip.end, fps));
      const durF = endF - startF;
      if (startF > cursor) {
        entries.push(`    <blank length="${startF - cursor}"/>`);
      }

      const id = `producer${prodIdx++}`;
      const props = [];
      let resource = '';

      if (clip.kind === 'audio') {
        const asset = assets[clip.assetId];
        resource = asset ? mediaMap.get(asset.id) || asset.name : clip.label || 'audio';
        props.push(`<property name="resource">${xmlEscape(resource)}</property>`);
        props.push(`<property name="mlt_service">avformat</property>`);
        props.push(`<property name="artmatic:label">${xmlEscape(clip.label || '')}</property>`);
        if (clip.gainDb) props.push(`<property name="artmatic:gainDb">${clip.gainDb}</property>`);
      } else if (clip.kind === 'source') {
        if (clip.source.type === 'video' || clip.source.type === 'image') {
          const asset = assets[clip.source.assetId];
          resource = asset ? mediaMap.get(asset.id) || asset.name : clip.label || 'media';
          props.push(`<property name="resource">${xmlEscape(resource)}</property>`);
          props.push(`<property name="mlt_service">${clip.source.type === 'image' ? 'qimage' : 'avformat'}</property>`);
          if (clip.source.type === 'video' && clip.source.speed && Math.abs(clip.source.speed - 1) > 1e-4) {
            props.push(`<property name="artmatic:speed">${clip.source.speed}</property>`);
          }
        } else if (clip.source.type === 'solid') {
          resource = clip.source.color || '#000000';
          props.push(`<property name="resource">${xmlEscape(resource)}</property>`);
          props.push(`<property name="mlt_service">color</property>`);
        } else if (clip.source.type === 'subtitle' || clip.source.type === 'text') {
          const baked = bakedMap.get(clip.id);
          if (baked) {
            props.push(`<property name="resource">${xmlEscape(baked)}</property>`);
            props.push(`<property name="mlt_service">qimage</property>`);
          } else {
            const text =
              clip.source.type === 'subtitle'
                ? clip.source.text || ''
                : (clip.source.doc?.elements || []).filter((e) => e?.type === 'text').map((e) => e.text).join('\n');
            props.push(`<property name="mlt_service">kdenlivetitle</property>`);
            props.push(`<property name="xmldata">${xmlEscape(text)}</property>`);
          }
        } else {
          const baked = bakedMap.get(clip.id);
          if (baked) {
            props.push(`<property name="resource">${xmlEscape(baked)}</property>`);
            props.push(`<property name="mlt_service">qimage</property>`);
          } else {
            props.push(`<property name="resource">#1f2937</property>`);
            props.push(`<property name="mlt_service">color</property>`);
          }
        }
        props.push(`<property name="artmatic:label">${xmlEscape(clip.label || '')}</property>`);
        props.push(`<property name="artmatic:blend">${xmlEscape(clip.blend || 'normal')}</property>`);
        props.push(`<property name="artmatic:opacity">${clip.opacity ?? 1}</property>`);
        if (clip.transform) {
          props.push(`<property name="artmatic:transform">${xmlEscape(JSON.stringify(clip.transform))}</property>`);
        }
      }

      if (clip.curves && Object.keys(clip.curves).length > 0) {
        props.push(`<property name="artmatic:curves">${xmlEscape(JSON.stringify(clip.curves))}</property>`);
      }

      const inF = clip.kind === 'audio' ? secToFrames(clip.srcIn || 0, fps) : clip.source?.type === 'video' ? secToFrames(clip.source.srcIn || 0, fps) : 0;
      const outF = inF + durF - 1;
      producers.push(
        `  <producer id="${id}" in="0" out="${Math.max(outF, durF - 1)}">\n    ${props.join('\n    ')}\n  </producer>`,
      );
      entries.push(`    <entry producer="${id}" in="${inF}" out="${outF}"/>`);

      if (clip.kind === 'source' && clip.transitionOut) {
        const tDurF = Math.max(1, secToFrames(clip.transitionOut.duration || 0.5, fps));
        const tStart = Math.max(0, endF - Math.floor(tDurF / 2));
        transitions.push(
          `    <transition id="trans_${clip.id}" in="${tStart}" out="${tStart + tDurF}">\n` +
            `      <property name="mlt_service">luma</property>\n` +
            `      <property name="a_track">${trackNum}</property>\n` +
            `      <property name="b_track">${trackNum}</property>\n` +
            `      <property name="artmatic:defId">${xmlEscape(clip.transitionOut.defId || 'fade')}</property>\n` +
            `    </transition>`,
        );
      }

      cursor = Math.max(cursor, endF);
    }

    const kindProp = isAudio ? `\n    <property name="kdenlive:audio_track">1</property>` : '';
    playlists.push(
      `  <playlist id="${pid}">${kindProp}\n    <property name="kdenlive:track_name">${xmlEscape(track.name || (isAudio ? 'Audio' : 'Video'))}</property>\n${entries.join('\n')}\n  </playlist>`,
    );
    trackRefs.push(`    <track producer="${pid}"${isAudio ? ' hide="video"' : ''}/>`);
  }

  const totalFrames = Math.max(fps, secToFrames(project.duration || 1, fps));
  return (
    `<?xml version="1.0" encoding="utf-8"?>\n` +
    `<mlt LC_NUMERIC="C" producer="main_bin" version="7.22.0">\n` +
    `  <profile description="Artmatic" width="${w}" height="${h}" frame_rate_num="${fps}" frame_rate_den="1"/>\n` +
    `  <playlist id="main_bin">\n` +
    `    <property name="kdenlive:docproperties.name">${xmlEscape(project.name || 'Kdenlive Project')}</property>\n` +
    `    <property name="kdenlive:docproperties.guides">${xmlEscape(JSON.stringify(guides))}</property>\n` +
    `  </playlist>\n` +
    producers.join('\n') + '\n' +
    playlists.join('\n') + '\n' +
    `  <tractor id="tractor0" in="0" out="${totalFrames - 1}">\n` +
    trackRefs.join('\n') + '\n' +
    transitions.join('\n') + '\n' +
    `  </tractor>\n` +
    `</mlt>\n`
  );
}

/* ---------------------------------------------------------- 导入解析 */

export function parseKdenlive(xmlText, opts = {}) {
  const root = parseXml(xmlText);
  if (root.tag !== 'mlt') throw new Error('Not a valid Kdenlive / MLT XML file');

  const profile = findChildren(root, 'profile')[0];
  const fpsNum = Number(profile?.attrs?.frame_rate_num || 30);
  const fpsDen = Number(profile?.attrs?.frame_rate_den || 1);
  const fps = fpsNum > 0 && fpsDen > 0 ? fpsNum / fpsDen : 30;
  const w = Number(profile?.attrs?.width) || 1920;
  const h = Number(profile?.attrs?.height) || 1080;

  const producers = new Map();
  for (const tag of ['producer', 'chain']) {
    for (const node of findChildren(root, tag)) {
      if (node.attrs?.id) producers.set(node.attrs.id, getProps(node));
    }
  }

  const playlists = new Map();
  for (const pl of findChildren(root, 'playlist')) {
    if (pl.attrs?.id) playlists.set(pl.attrs.id, pl);
  }

  const mainBinProps = getProps(playlists.get('main_bin'));
  let markers = [];
  if (mainBinProps['kdenlive:docproperties.guides']) {
    try {
      const guides = JSON.parse(mainBinProps['kdenlive:docproperties.guides']);
      if (Array.isArray(guides)) {
        markers = guides
          .filter((g) => Number.isFinite(Number(g?.pos)))
          .map((g) => ({
            name: String(g.comment || 'Guide'),
            start: Math.max(0, Number(g.pos) / fps),
          }));
      }
    } catch {
      /* ignore bad guides JSON */
    }
  }

  const tractors = findChildren(root, 'tractor');
  const tractorsById = new Map();
  for (const tr of tractors) {
    if (tr.attrs?.id) tractorsById.set(tr.attrs.id, tr);
  }
  const projectTractor =
    tractors.find((tr) => getProps(tr)['kdenlive:projectTractor'] === '1') ||
    tractors[tractors.length - 1] ||
    null;

  function isBlackProducer(pid) {
    if (!pid || pid === 'black_track' || pid === 'main_bin') return true;
    const prod = producers.get(pid);
    return prod?.['kdenlive:playlistid'] === 'black_track';
  }

  function parsePlaylistClips(pl, isAudio) {
    const clips = [];
    let cursorSec = 0;
    for (const child of pl.children || []) {
      if (child.tag === 'blank') {
        cursorSec += mltTimeToSec(child.attrs?.length, fps);
        continue;
      }
      if (child.tag !== 'entry') continue;
      const prod = producers.get(child.attrs?.producer) || {};
      const inSec = mltTimeToSec(child.attrs?.in, fps);
      const outSec = mltTimeToSec(child.attrs?.out, fps);
      const dur = Math.max(1 / fps, outSec > inSec ? outSec - inSec + 1 / fps : 1);
      const start = cursorSec;
      const end = start + dur;
      cursorSec = end;
      if (end > maxEnd) maxEnd = end;

      const service = String(prod.mlt_service || '');
      const resource = String(prod.resource || '');
      const speed = Number(prod['artmatic:speed']) > 0 ? Number(prod['artmatic:speed']) : 1;
      const blendRaw = prod['artmatic:blend'] || 'normal';
      let transform = null;
      let curves = null;
      try {
        if (prod['artmatic:transform']) transform = JSON.parse(prod['artmatic:transform']);
        if (prod['artmatic:curves']) curves = JSON.parse(prod['artmatic:curves']);
      } catch {
        /* ignore */
      }

      if (service === 'color') {
        clips.push({
          sourceType: 'solid',
          label: prod['artmatic:label'] || resource || 'Color',
          start,
          end,
          color: mltColorToHex(resource),
          blend: VALID_BLENDS.has(blendRaw) ? blendRaw : 'normal',
          opacity: prod['artmatic:opacity'] !== undefined ? Number(prod['artmatic:opacity']) : 1,
          transform,
          curves,
          srcIn: 0,
          speed: 1,
          mediaName: '',
        });
      } else if (service === 'kdenlivetitle') {
        clips.push({
          sourceType: 'subtitle',
          label: prod['artmatic:label'] || 'Title',
          start,
          end,
          text: String(prod.xmldata || prod.text || 'Title').replace(/<[^>]+>/g, '').trim() || 'Title',
          blend: VALID_BLENDS.has(blendRaw) ? blendRaw : 'normal',
          opacity: prod['artmatic:opacity'] !== undefined ? Number(prod['artmatic:opacity']) : 1,
          transform,
          curves,
          srcIn: 0,
          speed: 1,
          mediaName: '',
        });
      } else {
        const mediaName = baseName(resource);
        clips.push({
          sourceType: isAudio ? 'audio' : service === 'qimage' ? 'image' : 'video',
          label: prod['artmatic:label'] || mediaName || 'Clip',
          start,
          end,
          srcIn: inSec,
          speed,
          mediaName,
          targetUrl: resource,
          blend: VALID_BLENDS.has(blendRaw) ? blendRaw : 'normal',
          opacity: prod['artmatic:opacity'] !== undefined ? Number(prod['artmatic:opacity']) : 1,
          transform,
          curves,
          gainDb: Number(prod['artmatic:gainDb']) || 0,
        });
      }
    }
    return clips;
  }

  // 递归展开 Kdenlive 24+/26.08 三层嵌套 tractor（projectTractor -> 序列 tractor -> 单轨 tractor -> A/B playlist）
  const tracks = [];
  let maxEnd = 0;
  let mainTractor = projectTractor;
  const visited = new Set();

  function collectTracksFromTractor(trNode) {
    if (!trNode) return;
    const tid = trNode.attrs?.id || '';
    if (tid && visited.has(tid)) return;
    if (tid) visited.add(tid);

    const multitrack = findChildren(trNode, 'multitrack')[0] || trNode;
    const tNodes = findChildren(multitrack, 'track');
    for (const tn of tNodes) {
      const pid = tn.attrs?.producer;
      if (isBlackProducer(pid)) continue;

      const subTractor = tractorsById.get(pid);
      if (subTractor) {
        const subMt = findChildren(subTractor, 'multitrack')[0] || subTractor;
        const subTrackNodes = findChildren(subMt, 'track');
        const refsSubTractors = subTrackNodes.some((st) => tractorsById.has(st.attrs?.producer));
        if (refsSubTractors) {
          mainTractor = subTractor;
          collectTracksFromTractor(subTractor);
          continue;
        }
        // 单轨 tractor：合并其 A/B playlist
        const subProps = getProps(subTractor);
        const isAudio =
          tn.attrs?.hide === 'video' ||
          subProps['kdenlive:audio_track'] === '1' ||
          subTrackNodes.some((st) => st.attrs?.hide === 'video');
        const trackName = subProps['kdenlive:track_name'] || (isAudio ? 'Audio' : 'Video');
        const mergedClips = [];
        for (const st of subTrackNodes) {
          const pl = playlists.get(st.attrs?.producer);
          if (!pl) continue;
          const plProps = getProps(pl);
          const plIsAudio = isAudio || st.attrs?.hide === 'video' || plProps['kdenlive:audio_track'] === '1';
          mergedClips.push(...parsePlaylistClips(pl, plIsAudio));
        }
        mergedClips.sort((a, b) => a.start - b.start);
        tracks.push({
          name: trackName,
          kind: isAudio ? 'audio' : 'visual',
          clips: mergedClips,
          transitions: [],
        });
        continue;
      }

      const pl = playlists.get(pid);
      if (!pl) continue;
      const plProps = getProps(pl);
      const isAudio = tn.attrs?.hide === 'video' || plProps['kdenlive:audio_track'] === '1';
      const trackName = plProps['kdenlive:track_name'] || (isAudio ? 'Audio' : 'Video');
      tracks.push({
        name: trackName,
        kind: isAudio ? 'audio' : 'visual',
        clips: parsePlaylistClips(pl, isAudio),
        transitions: [],
      });
    }
  }

  collectTracksFromTractor(projectTractor);

  // 若存在非空轨，剔除源工程中的纯空轨，减少冗余轨道
  const nonEmptyTracks = tracks.filter((t) => t.clips.length > 0);
  const finalTracks = nonEmptyTracks.length > 0 ? nonEmptyTracks : tracks;

  if (mainTractor) {
    for (const tr of findChildren(mainTractor, 'transition')) {
      const props = getProps(tr);
      const service = String(props.mlt_service || '');
      if (service !== 'luma' && service !== 'dissolve' && !props['artmatic:defId']) continue;
      const aIdx = Number(props.a_track);
      const track = tracks[Math.max(0, Math.min(tracks.length - 1, Number.isFinite(aIdx) ? aIdx - 1 : 0))];
      if (!track || track.kind !== 'visual') continue;
      const tIn = mltTimeToSec(tr.attrs?.in, fps);
      const tOut = mltTimeToSec(tr.attrs?.out, fps);
      const dur = Math.max(0.1, tOut > tIn ? tOut - tIn : 0.5);
      const matchIdx = track.clips.findIndex((c) => Math.abs(c.end - (tIn + dur / 2)) < dur + 0.5);
      if (matchIdx >= 0) {
        track.transitions.push({
          clipIndex: matchIdx,
          defId: props['artmatic:defId'] || 'fade',
          duration: dur,
          side: 'out',
        });
      }
    }
  }

  const fallbackName = typeof opts.fallbackName === 'string' ? opts.fallbackName.replace(/\.kdenlive$/i, '').trim() : '';
  return {
    name: mainBinProps['kdenlive:docproperties.name'] || fallbackName || 'Kdenlive Project',
    fps,
    resolution: { w, h },
    duration: Math.max(1, maxEnd),
    markers,
    tracks: finalTracks,
  };
}

async function applyCurves(api, clipId, curves) {
  if (!curves || typeof curves !== 'object') return;
  for (const [param, curve] of Object.entries(curves)) {
    if (curve && Array.isArray(curve.keys) && curve.keys.length > 0) {
      await api.timeline.command('set_curve', { clipId, param, curve });
    }
  }
}

async function importParsed(api, parsed) {
  const assetByBase = indexAssetsByBase(api);
  const pending = [];
  let imported = 0;

  await api.timeline.command('set_project', {
    name: parsed.name,
    fps: parsed.fps,
    resolution: parsed.resolution,
    duration: parsed.duration,
  });

  for (const trSpec of parsed.tracks) {
    const addedTrack = await api.timeline.command('add_track', {
      kind: trSpec.kind,
      name: trSpec.name,
    });
    const trackId = addedTrack.trackId;
    const clipIds = [];

    for (const c of trSpec.clips) {
      if (trSpec.kind === 'audio') {
        const asset = c.mediaName ? assetByBase.get(normKey(c.mediaName)) : null;
        if (asset && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio !== false))) {
          const added = await api.timeline.command('add_clip', {
            trackId,
            kind: 'audio',
            start: c.start,
            end: c.end,
            label: c.label,
            assetId: asset.id,
            srcIn: c.srcIn || 0,
          });
          if (c.gainDb) await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { gainDb: c.gainDb } });
          await applyCurves(api, added.clipId, c.curves);
          clipIds.push(added.clipId);
          imported++;
        } else {
          clipIds.push(null);
          if (c.mediaName) pending.push({ ...c, kind: 'audio', trackId, clipId: null });
        }
        continue;
      }

      let added;
      if (c.sourceType === 'solid') {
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
        });
      } else if (c.sourceType === 'subtitle') {
        added = await api.timeline.command('add_clip', {
          trackId,
          kind: 'subtitle',
          start: c.start,
          end: c.end,
          label: c.label,
          text: c.text || 'Title',
          blend: c.blend,
          opacity: c.opacity,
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
            ...(asset.kind === 'video' ? { srcIn: c.srcIn || 0, speed: c.speed || 1 } : {}),
            blend: c.blend,
            opacity: c.opacity,
          });
        } else {
          added = await api.timeline.command('add_clip', {
            trackId,
            kind: 'solid',
            start: c.start,
            end: c.end,
            label: c.mediaName ? `[缺失] ${c.mediaName}` : c.label,
            color: MISSING_COLOR,
            blend: c.blend,
            opacity: c.opacity,
            fit: 'stretch',
          });
          if (c.mediaName) pending.push({ ...c, kind: 'visual', trackId, clipId: added.clipId });
        }
      }

      if (c.transform) {
        await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { transform: c.transform } });
      }
      await applyCurves(api, added.clipId, c.curves);
      clipIds.push(added.clipId);
      imported++;
    }

    for (const tr of trSpec.transitions || []) {
      const clipId = clipIds[tr.clipIndex];
      if (!clipId) continue;
      try {
        await api.timeline.command('set_transition', {
          clipId,
          defId: tr.defId,
          duration: tr.duration,
          side: tr.side,
        });
      } catch (err) {
        api.log('skip transition', String(err));
      }
    }
  }

  for (const m of parsed.markers || []) {
    await api.timeline.command('edit_sections', { op: 'add', start: m.start, name: m.name });
  }

  const prev = api.state.get(RELINK_STATE_KEY);
  api.state.set(RELINK_STATE_KEY, Array.isArray(prev) ? [...prev, ...pending] : pending);
  api.ui.notify(
    pending.length > 0 ? `Kdenlive 已导入 ${imported} 个片段，${pending.length} 处素材待重连` : `Kdenlive 已导入 ${imported} 个片段`,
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

  await api.transaction('重连 Kdenlive 缺失素材', async () => {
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
        });
        if (entry.gainDb) await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { gainDb: entry.gainDb } });
        await applyCurves(api, added.clipId, entry.curves);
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
          label: entry.label || asset.name,
          assetId: asset.id,
          ...(asset.kind === 'video' ? { srcIn: entry.srcIn || 0, speed: entry.speed || 1 } : {}),
          blend: entry.blend || 'normal',
          opacity: entry.opacity ?? 1,
        });
        if (entry.transform) {
          await api.timeline.command('set_clip_props', { clipId: added.clipId, patch: { transform: entry.transform } });
        }
        await applyCurves(api, added.clipId, entry.curves);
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
          <span style="font-weight:600;">Kdenlive 缺失素材</span>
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
  id: 'example-kdenlive-io',
  name: 'Kdenlive 项目导入/导出',
  version: '1.0.0',
  license: 'Apache-2.0',
  permissions: ['timeline:write', 'typography:write', 'export:fs', 'import:file'],

  panels: [
    {
      id: 'relink-panel',
      name: 'Kdenlive 素材重连',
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
      desc: '按文件名将 Kdenlive 占位片段与音频恢复为素材池中的媒体。',
      params: [],
      run: (api) => relinkPending(api),
    },
  ],

  exporters: [
    {
      id: 'export-kdenlive',
      name: 'Kdenlive (.kdenlive)',
      desc: '导出 MLT XML 工程文件；ZIP/目录模式可打包素材并烘焙生成式与排版静帧。',
      extensions: ['.kdenlive'],
      outputModes: ['file', 'zip', 'directory'],
      params: [
        { key: 'includeMedia', labelKey: '打包工程素材', type: 'checkbox', defaultValue: 1 },
        { key: 'bakeProcedural', labelKey: '烘焙生成式/3D 片段', type: 'checkbox', defaultValue: 0 },
        { key: 'bakeTypography', labelKey: '烘焙排版静帧', type: 'checkbox', defaultValue: 0 },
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
              ? `${proc} 个生成式/3D 片段将烘焙为静帧`
              : `${proc} 个生成式/3D 片段将降级为纯色占位`,
          });
        }
        const mediaIds = args.includeMedia ? collectReferencedMedia(snap) : [];
        return { warnings, estimatedFiles: 1 + mediaIds.length + (args.bakeProcedural ? proc : 0) + (args.bakeTypography ? typo : 0) };
      },
      async run(api, args, ctx) {
        const snap = api.project.snapshot();
        if (!snap) throw new Error('No active project');
        const bundle = ctx.output.mode !== 'file';
        const mediaMap = new Map();
        const bakedMap = new Map();
        const mediaIds = bundle && args.includeMedia ? collectReferencedMedia(snap) : [];
        const bakeItems = [];
        if (bundle && (args.bakeProcedural || args.bakeTypography)) {
          for (const tr of snap.tracks || []) {
            if (tr.kind !== 'visual') continue;
            for (const c of tr.clips || []) {
              if (c.kind !== 'source') continue;
              const isProc = c.source.type === 'algo' || c.source.type === 'three' || c.source.type === 'layout';
              if ((isProc && args.bakeProcedural) || (c.source.type === 'text' && args.bakeTypography)) {
                bakeItems.push({ clip: c, trackId: tr.id });
              }
            }
          }
        }
        const total = 1 + mediaIds.length + bakeItems.length;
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
          ctx.reportProgress(++step / total);
        }

        for (const item of bakeItems) {
          if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const tMid = item.clip.start + (item.clip.end - item.clip.start) * 0.5;
          const blob = await ctx.renderFrame(tMid, { onlyTrackId: item.trackId, format: 'png' });
          const rel = `baked/${safeFileStem(item.clip.id)}.png`;
          bakedMap.set(item.clip.id, rel);
          entries.push({ path: rel, data: blob });
          ctx.reportProgress(++step / total);
        }

        const stem = safeFileStem(snap.name);
        const bytes = new TextEncoder().encode(serializeKdenlive(snap, { mediaMap, bakedMap }));
        const mainPath = `${stem}.kdenlive`;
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
      id: 'import-kdenlive',
      name: 'Kdenlive (.kdenlive)',
      desc: '导入 Kdenlive MLT XML 工程并记录缺失素材供一键重连。',
      extensions: ['.kdenlive'],
      targetProject: true,
      params: [],
      async run(api, file) {
        return importParsed(api, parseKdenlive(await file.text(), { fallbackName: file?.name || '' }));
      },
    },
  ],
};
