/**
 * example-premiere-xml — Adobe Premiere Pro FCP7 XML (.xml) / .prproj 导入导出示例插件（API v5）。
 *
 * 零依赖单文件 ESM（内置纯 JS XML 解析/序列化，不依赖 DOMParser）。
 * - 导出（.xml）：标准 FCP7 XML `<xmeml version="4">`，支持 file / zip / directory，
 *   可打包 media/ 与烘焙 baked/ 静帧，并写入基础运动 / 不透明度 / 音量关键帧与标记。
 * - 导入（targetProject: true）：
 *   1. FCP7 XML (`.xml`)：解析 sequence/rate/media/video/audio/clipitem/transitionitem/filter/marker。
 *   2. Premiere 工程 (`.prproj`)：检测 gzip 文件头并经 `DecompressionStream('gzip')` 解压，
 *      尽力提取 Media/VideoClip/AudioClip/Sequence 时间与文件名信息（完整私有对象图不保证）。
 * - 缺失素材按 basename 自动匹配素材池；未匹配视觉片段生成 [缺失] 纯色占位，支持一键重连。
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
    const selfClose = m[3] === '/';
    if (isClose) {
      while (stack.length > 1) {
        if (stack.pop().tag === tag) break;
      }
      continue;
    }
    const node = { tag, attrs: parseAttrs(m[2] || ''), children: [], text: '' };
    stack[stack.length - 1].children.push(node);
    if (!selfClose) stack.push(node);
  }
  return root.children[0] || root;
}

function child(node, tag) {
  return (node?.children || []).find((c) => c.tag === tag) || null;
}

function children(node, tag) {
  return (node?.children || []).filter((c) => c.tag === tag);
}

function childText(node, tag, fallback = '') {
  const n = child(node, tag);
  return n ? String(n.text || '').trim() : fallback;
}

function walkNodes(node, cb) {
  if (!node) return;
  cb(node);
  for (const c of node.children || []) walkNodes(c, cb);
}

/* ---------------------------------------------------------- 工具函数 */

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
  const s = String(name || 'sequence').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return s || 'sequence';
}

function frames(sec, fps) {
  return Math.max(0, Math.round(sec * fps));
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

function toPathUrl(rel) {
  const clean = String(rel || '').replace(/\\/g, '/');
  return clean.startsWith('file://') ? clean : `file://localhost/${clean.split('/').map(encodeURIComponent).join('/')}`;
}

/* ---------------------------------------------------------- FCP7 XML 序列化 */

export function serializeFcp7Xml(project, opts = {}) {
  const fps = Math.max(1, Math.round(project.fps || 30));
  const w = project.resolution?.w || 1920;
  const h = project.resolution?.h || 1080;
  const durationF = Math.max(fps, frames(project.duration || 1, fps));
  const assets = project.assets || {};
  const mediaMap = opts.mediaMap || new Map();
  const bakedMap = opts.bakedMap || new Map();

  const videoTracksXml = [];
  const audioTracksXml = [];
  let itemIdx = 1;
  const seenFiles = new Set();

  for (const track of project.tracks || []) {
    const isAudio = track.kind === 'audio';
    const items = [];
    const sorted = [...(track.clips || [])].sort((a, b) => a.start - b.start);

    for (const clip of sorted) {
      if (clip.kind === 'effect') continue;
      const cid = `clipitem-${itemIdx++}`;
      const startF = frames(clip.start, fps);
      const endF = Math.max(startF + 1, frames(clip.end, fps));
      const durF = endF - startF;
      const speed = clip.kind === 'source' && clip.source.type === 'video' ? clip.source.speed || 1 : 1;
      const srcInF =
        clip.kind === 'audio'
          ? frames(clip.srcIn || 0, fps)
          : clip.source?.type === 'video'
            ? frames(clip.source.srcIn || 0, fps)
            : 0;
      const srcOutF = srcInF + Math.max(1, Math.round(durF * speed));

      let fileXml = '';
      if (clip.kind === 'audio' && assets[clip.assetId]) {
        const asset = assets[clip.assetId];
        const path = mediaMap.get(asset.id) || asset.name;
        fileXml = seenFiles.has(asset.id)
          ? `              <file id="file-${xmlEscape(asset.id)}"/>`
          : `              <file id="file-${xmlEscape(asset.id)}">\n                <name>${xmlEscape(asset.name)}</name>\n                <pathurl>${xmlEscape(toPathUrl(path))}</pathurl>\n                <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>\n                <duration>${Math.max(srcOutF, frames(asset.durationSec || 0, fps))}</duration>\n              </file>`;
        seenFiles.add(asset.id);
      } else if (clip.kind === 'source' && (clip.source.type === 'video' || clip.source.type === 'image') && assets[clip.source.assetId]) {
        const asset = assets[clip.source.assetId];
        const path = mediaMap.get(asset.id) || asset.name;
        fileXml = seenFiles.has(asset.id)
          ? `              <file id="file-${xmlEscape(asset.id)}"/>`
          : `              <file id="file-${xmlEscape(asset.id)}">\n                <name>${xmlEscape(asset.name)}</name>\n                <pathurl>${xmlEscape(toPathUrl(path))}</pathurl>\n                <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>\n                <duration>${Math.max(srcOutF, frames(asset.durationSec || 0, fps))}</duration>\n              </file>`;
        seenFiles.add(asset.id);
      } else if (clip.kind === 'source' && bakedMap.has(clip.id)) {
        const path = bakedMap.get(clip.id);
        fileXml = `              <file id="file-baked-${xmlEscape(clip.id)}">\n                <name>${xmlEscape(baseName(path))}</name>\n                <pathurl>${xmlEscape(toPathUrl(path))}</pathurl>\n              </file>`;
      }

      const filters = [];
      if (clip.kind === 'source') {
        const opCurve = clip.curves?.opacity;
        const opKeys = (opCurve?.keys || [])
          .map((k) => `                  <keyframe><when>${frames(k.t, fps)}</when><value>${Math.round(k.v * 10000) / 100}</value></keyframe>`)
          .join('\n');
        filters.push(
          `              <filter>\n                <effect>\n                  <name>Opacity</name><effectid>opacity</effectid>\n                  <parameter><parameterid>opacity</parameterid><name>opacity</name><value>${Math.round((clip.opacity ?? 1) * 100)}</value>${opKeys ? `\n${opKeys}` : ''}</parameter>\n                </effect>\n              </filter>`,
        );
        if (clip.source.type === 'solid') {
          filters.push(
            `              <filter><effect><name>SolidColor</name><effectid>artmatic-solid</effectid><parameter><parameterid>color</parameterid><value>${xmlEscape(clip.source.color || '#000000')}</value></parameter></effect></filter>`,
          );
        }
        if (clip.source.type === 'subtitle' || clip.source.type === 'text') {
          const text =
            clip.source.type === 'subtitle'
              ? clip.source.text || ''
              : (clip.source.doc?.elements || []).filter((e) => e?.type === 'text').map((e) => e.text).join('\n');
          filters.push(
            `              <filter><effect><name>Text</name><effectid>artmatic-text</effectid><parameter><parameterid>text</parameterid><value>${xmlEscape(text)}</value></parameter></effect></filter>`,
          );
        }
        if (clip.transform) {
          const sx = Math.round((clip.transform.sx ?? 1) * 10000) / 100;
          const rot = Math.round((clip.transform.rot ?? 0) * (180 / Math.PI) * 100) / 100;
          filters.push(
            `              <filter><effect><name>Basic Motion</name><effectid>basic</effectid><parameter><parameterid>scale</parameterid><value>${sx}</value></parameter><parameter><parameterid>rotation</parameterid><value>${rot}</value></parameter><parameter><parameterid>center</parameterid><value><horiz>${clip.transform.x - 0.5}</horiz><vert>${clip.transform.y - 0.5}</vert></value></parameter></effect></filter>`,
          );
        }
        if (clip.blend && clip.blend !== 'normal') {
          filters.push(
            `              <filter><effect><name>BlendMode</name><effectid>artmatic-blend</effectid><parameter><parameterid>mode</parameterid><value>${xmlEscape(clip.blend)}</value></parameter></effect></filter>`,
          );
        }
      } else if (clip.kind === 'audio' && clip.gainDb) {
        filters.push(
          `              <filter><effect><name>Audio Levels</name><effectid>audiolevels</effectid><parameter><parameterid>level</parameterid><value>${Math.pow(10, clip.gainDb / 20).toFixed(4)}</value></parameter></effect></filter>`,
        );
      }

      if (clip.kind === 'source' && clip.transitionIn) {
        const tDurF = Math.max(1, frames(clip.transitionIn.duration || 0.5, fps));
        items.push(
          `            <transitionitem><start>${Math.max(0, startF - Math.floor(tDurF / 2))}</start><end>${startF + Math.ceil(tDurF / 2)}</end><alignment>center</alignment><effect><name>${xmlEscape(clip.transitionIn.defId || 'Cross Dissolve')}</name><effectid>${xmlEscape(clip.transitionIn.defId || 'fade')}</effectid></effect></transitionitem>`,
        );
      }

      items.push(
        `            <clipitem id="${cid}">\n` +
          `              <name>${xmlEscape(clip.label || 'Clip')}</name>\n` +
          `              <duration>${srcOutF}</duration>\n` +
          `              <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>\n` +
          `              <start>${startF}</start><end>${endF}</end>\n` +
          `              <in>${srcInF}</in><out>${srcOutF}</out>\n` +
          (fileXml ? `${fileXml}\n` : '') +
          (filters.length ? `${filters.join('\n')}\n` : '') +
          `            </clipitem>`,
      );

      if (clip.kind === 'source' && clip.transitionOut) {
        const tDurF = Math.max(1, frames(clip.transitionOut.duration || 0.5, fps));
        items.push(
          `            <transitionitem><start>${Math.max(0, endF - Math.floor(tDurF / 2))}</start><end>${endF + Math.ceil(tDurF / 2)}</end><alignment>center</alignment><effect><name>${xmlEscape(clip.transitionOut.defId || 'Cross Dissolve')}</name><effectid>${xmlEscape(clip.transitionOut.defId || 'fade')}</effectid></effect></transitionitem>`,
        );
      }
    }

    const block = `          <track>\n            <name>${xmlEscape(track.name || (isAudio ? 'Audio' : 'Video'))}</name>\n${items.join('\n')}\n          </track>`;
    if (isAudio) audioTracksXml.push(block);
    else videoTracksXml.push(block);
  }

  const markersXml = (project.sections || [])
    .map((s) => {
      const f = frames(s.start || 0, fps);
      return `      <marker><name>${xmlEscape(s.name || 'Marker')}</name><in>${f}</in><out>${f}</out></marker>`;
    })
    .join('\n');

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<xmeml version="4">\n` +
    `  <sequence id="seq-1">\n` +
    `    <name>${xmlEscape(project.name || 'Premiere Sequence')}</name>\n` +
    `    <duration>${durationF}</duration>\n` +
    `    <rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate>\n` +
    (markersXml ? `${markersXml}\n` : '') +
    `    <media>\n` +
    `      <video>\n` +
    `        <format><samplecharacteristics><width>${w}</width><height>${h}</height><rate><timebase>${fps}</timebase><ntsc>FALSE</ntsc></rate></samplecharacteristics></format>\n` +
    `${videoTracksXml.join('\n')}\n` +
    `      </video>\n` +
    `      <audio>\n` +
    `${audioTracksXml.join('\n')}\n` +
    `      </audio>\n` +
    `    </media>\n` +
    `  </sequence>\n` +
    `</xmeml>\n`
  );
}

/* ---------------------------------------------------------- FCP7 XML 解析 */

export function parseFcp7Xml(xmlText) {
  const root = parseXml(xmlText);
  const seq = root.tag === 'sequence' ? root : child(root, 'sequence');
  if (!seq) throw new Error('No <sequence> found in FCP7 XML');

  const rateNode = child(seq, 'rate');
  const fps = Number(childText(rateNode, 'timebase', '30')) || 30;
  const media = child(seq, 'media');
  const video = child(media, 'video');
  const audio = child(media, 'audio');
  const sc = child(child(video, 'format'), 'samplecharacteristics');
  const w = Number(childText(sc, 'width', '1920')) || 1920;
  const h = Number(childText(sc, 'height', '1080')) || 1080;

  const fileIndex = new Map();
  walkNodes(seq, (node) => {
    if (node.tag === 'file' && node.attrs?.id) {
      const name = childText(node, 'name');
      const pathurl = childText(node, 'pathurl');
      if (name || pathurl) fileIndex.set(node.attrs.id, { name, pathurl });
    }
  });

  const markers = children(seq, 'marker').map((m) => ({
    name: childText(m, 'name', 'Marker'),
    start: Math.max(0, (Number(childText(m, 'in', '0')) || 0) / fps),
  }));

  const tracks = [];
  let maxEnd = (Number(childText(seq, 'duration', '0')) || 0) / fps;

  function parseTrackGroup(group, kind) {
    for (const tr of children(group, 'track')) {
      const clips = [];
      const transitions = [];
      const trName = childText(tr, 'name', kind === 'audio' ? 'Audio' : 'Video');

      for (const node of tr.children || []) {
        if (node.tag === 'transitionitem') {
          const tStart = (Number(childText(node, 'start', '0')) || 0) / fps;
          const tEnd = (Number(childText(node, 'end', '0')) || 0) / fps;
          const defId = childText(child(node, 'effect'), 'effectid', 'fade') || 'fade';
          transitions.push({
            atSec: (tStart + tEnd) / 2,
            duration: Math.max(0.05, tEnd - tStart || 0.5),
            defId,
          });
          continue;
        }
        if (node.tag !== 'clipitem') continue;
        const cRate = Number(childText(child(node, 'rate'), 'timebase', String(fps))) || fps;
        const startF = Number(childText(node, 'start', '0'));
        const endF = Number(childText(node, 'end', '0'));
        const inF = Number(childText(node, 'in', '0'));
        const outF = Number(childText(node, 'out', String(endF - startF)));
        const start = Math.max(0, startF / cRate);
        const end = Math.max(start + 1 / cRate, endF / cRate);
        const srcIn = Math.max(0, inF / cRate);
        const srcDur = Math.max(1 / cRate, (outF - inF) / cRate);
        const speed = Math.max(0.05, Math.min(100, srcDur / (end - start)));
        if (end > maxEnd) maxEnd = end;

        const fileNode = child(node, 'file');
        const fileInfo = fileNode?.attrs?.id ? fileIndex.get(fileNode.attrs.id) || {} : {};
        const pathurl = childText(fileNode, 'pathurl') || fileInfo.pathurl || '';
        const mediaName = baseName(childText(fileNode, 'name') || fileInfo.name || pathurl);

        let opacity = 1;
        let blend = 'normal';
        let solidColor = null;
        let text = null;
        let transform = null;
        let gainDb = 0;
        const curves = {};

        for (const f of children(node, 'filter')) {
          const ef = child(f, 'effect');
          const eid = childText(ef, 'effectid');
          if (eid === 'opacity') {
            for (const p of children(ef, 'parameter')) {
              if (childText(p, 'parameterid') === 'opacity') {
                const v = Number(childText(p, 'value', '100'));
                if (Number.isFinite(v)) opacity = Math.max(0, Math.min(1, v / 100));
                const kfs = children(p, 'keyframe').map((kf) => ({
                  t: (Number(childText(kf, 'when', '0')) || 0) / cRate,
                  v: Math.max(0, Math.min(1, (Number(childText(kf, 'value', '100')) || 0) / 100)),
                }));
                if (kfs.length) curves.opacity = { keys: kfs };
              }
            }
          } else if (eid === 'basic') {
            transform = transform || { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 };
            for (const p of children(ef, 'parameter')) {
              const pid = childText(p, 'parameterid');
              if (pid === 'scale') {
                const v = Number(childText(p, 'value', '100')) / 100;
                if (Number.isFinite(v) && v > 0) {
                  transform.sx = v;
                  transform.sy = v;
                }
              } else if (pid === 'rotation') {
                const deg = Number(childText(p, 'value', '0'));
                if (Number.isFinite(deg)) transform.rot = (deg * Math.PI) / 180;
              } else if (pid === 'center') {
                const val = child(p, 'value');
                const hx = Number(childText(val, 'horiz', '0'));
                const vy = Number(childText(val, 'vert', '0'));
                if (Number.isFinite(hx)) transform.x = 0.5 + hx;
                if (Number.isFinite(vy)) transform.y = 0.5 + vy;
              }
            }
          } else if (eid === 'artmatic-solid') {
            solidColor = childText(child(ef, 'parameter'), 'value', '#000000');
          } else if (eid === 'artmatic-text') {
            text = childText(child(ef, 'parameter'), 'value', 'Title');
          } else if (eid === 'artmatic-blend') {
            const mode = childText(child(ef, 'parameter'), 'value', 'normal');
            if (VALID_BLENDS.has(mode)) blend = mode;
          } else if (eid === 'audiolevels') {
            const lin = Number(childText(child(ef, 'parameter'), 'value', '1'));
            if (Number.isFinite(lin) && lin > 0) gainDb = 20 * Math.log10(lin);
          }
        }

        const isImage = /\.(png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(mediaName);
        clips.push({
          label: childText(node, 'name', mediaName || 'Clip'),
          start,
          end,
          srcIn,
          speed,
          mediaName,
          targetUrl: pathurl,
          sourceType: kind === 'audio' ? 'audio' : solidColor ? 'solid' : text !== null ? 'subtitle' : isImage ? 'image' : 'video',
          color: solidColor || '#000000',
          text: text || '',
          blend,
          opacity,
          transform,
          gainDb,
          curves: Object.keys(curves).length ? curves : null,
        });
      }

      tracks.push({ name: trName, kind, clips, transitions });
    }
  }

  parseTrackGroup(video, 'visual');
  parseTrackGroup(audio, 'audio');

  return {
    name: childText(seq, 'name', 'Premiere Sequence'),
    fps,
    resolution: { w, h },
    duration: Math.max(1, maxEnd),
    markers,
    tracks,
  };
}

/* ---------------------------------------------------------- .prproj 解压尽力导入 */

async function maybeGunzip(bytes) {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    const ab = await new Response(stream).arrayBuffer();
    return new TextDecoder().decode(ab);
  }
  return new TextDecoder().decode(bytes);
}

export async function parsePrprojBestEffort(fileOrBytes) {
  const bytes =
    fileOrBytes instanceof Uint8Array
      ? fileOrBytes
      : new Uint8Array(await fileOrBytes.arrayBuffer());
  const xmlText = await maybeGunzip(bytes);
  const root = parseXml(xmlText);
  const TICKS_PER_SEC = 254016000000;

  let name = 'Premiere Project';
  const clips = [];
  walkNodes(root, (node) => {
    if (node.tag === 'Sequence') {
      const n = childText(node, 'Name');
      if (n) name = n;
    }
    if (node.tag === 'VideoClipTrackItem' || node.tag === 'ClipTrackItem') {
      const startTicks = Number(childText(node, 'Start', '0'));
      const endTicks = Number(childText(node, 'End', '0'));
      if (endTicks > startTicks) {
        const start = startTicks / TICKS_PER_SEC;
        const end = endTicks / TICKS_PER_SEC;
        const label = childText(node, 'Name', 'Clip');
        clips.push({
          label,
          start,
          end,
          srcIn: 0,
          speed: 1,
          mediaName: baseName(label),
          targetUrl: label,
          sourceType: 'video',
          color: '#000000',
          text: '',
          blend: 'normal',
          opacity: 1,
          transform: null,
          gainDb: 0,
          curves: null,
        });
      }
    }
  });

  if (clips.length === 0) {
    walkNodes(root, (node) => {
      if (node.tag === 'Media') {
        const fp = childText(node, 'FilePath') || childText(node, 'Title');
        const bn = baseName(fp);
        if (bn) {
          const start = clips.length * 3;
          clips.push({
            label: bn,
            start,
            end: start + 3,
            srcIn: 0,
            speed: 1,
            mediaName: bn,
            targetUrl: fp,
            sourceType: 'video',
            color: '#000000',
            text: '',
            blend: 'normal',
            opacity: 1,
            transform: null,
            gainDb: 0,
            curves: null,
          });
        }
      }
    });
  }

  clips.sort((a, b) => a.start - b.start);
  const maxEnd = clips.reduce((m, c) => Math.max(m, c.end), 1);
  return {
    name,
    fps: 30,
    resolution: { w: 1920, h: 1080 },
    duration: maxEnd,
    markers: [],
    tracks: [{ name: 'V1 (prproj)', kind: 'visual', clips, transitions: [] }],
  };
}

/* ---------------------------------------------------------- 导入与重连 */

async function applyCurves(api, clipId, curves) {
  if (!curves || typeof curves !== 'object') return;
  for (const [param, curve] of Object.entries(curves)) {
    if (curve && Array.isArray(curve.keys) && curve.keys.length > 0) {
      await api.timeline.command('set_curve', { clipId, param, curve });
    }
  }
}

async function importParsed(api, parsed, sourceLabel) {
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
    const placedClips = [];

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
          placedClips.push({ id: added.clipId, start: c.start, end: c.end });
          imported++;
        } else {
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
      placedClips.push({ id: added.clipId, start: c.start, end: c.end });
      imported++;
    }

    if (trSpec.kind === 'visual') {
      for (const tr of trSpec.transitions || []) {
        const best = placedClips.find((p) => Math.abs(p.end - tr.atSec) < tr.duration + 0.5);
        if (!best) continue;
        try {
          await api.timeline.command('set_transition', {
            clipId: best.id,
            defId: tr.defId === 'Cross Dissolve' ? 'fade' : tr.defId,
            duration: tr.duration,
            side: 'out',
          });
        } catch (err) {
          api.log('skip transition', String(err));
        }
      }
    }
  }

  for (const m of parsed.markers || []) {
    await api.timeline.command('edit_sections', { op: 'add', start: m.start, name: m.name });
  }

  const prev = api.state.get(RELINK_STATE_KEY);
  api.state.set(RELINK_STATE_KEY, Array.isArray(prev) ? [...prev, ...pending] : pending);
  api.ui.notify(
    pending.length > 0
      ? `${sourceLabel} 已导入 ${imported} 个片段，${pending.length} 处素材待重连`
      : `${sourceLabel} 已导入 ${imported} 个片段`,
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

  await api.transaction('重连 Premiere 缺失素材', async () => {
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
          <span style="font-weight:600;">Premiere 缺失素材</span>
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
  id: 'example-premiere-xml',
  name: 'Premiere FCP7 XML 导入/导出',
  version: '1.0.0',
  license: 'Apache-2.0',
  permissions: ['timeline:write', 'typography:write', 'export:fs', 'import:file'],

  panels: [
    {
      id: 'relink-panel',
      name: 'Premiere 素材重连',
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
      desc: '按文件名将 Premiere 占位片段与音频恢复为当前素材池中的媒体。',
      params: [],
      run: (api) => relinkPending(api),
    },
  ],

  exporters: [
    {
      id: 'export-fcp7-xml',
      name: 'Premiere FCP7 XML (.xml)',
      desc: '导出可由 Premiere Pro 与 After Effects 导入的 FCP7 XML；ZIP/目录模式可打包素材与烘焙静帧。',
      extensions: ['.xml'],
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
              : `${proc} 个生成式/3D 片段无法直译，导出时仅保留片段时间窗`,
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
        const bytes = new TextEncoder().encode(serializeFcp7Xml(snap, { mediaMap, bakedMap }));
        const mainPath = `${stem}.xml`;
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
      id: 'import-fcp7-xml',
      name: 'Premiere FCP7 XML (.xml)',
      desc: '导入 FCP7 XML 序列并保留基础运动、不透明度关键帧、转场与标记。',
      extensions: ['.xml'],
      targetProject: true,
      params: [],
      async run(api, file) {
        return importParsed(api, parseFcp7Xml(await file.text()), 'FCP7 XML');
      },
    },
    {
      id: 'import-prproj',
      name: 'Premiere Pro (.prproj, 尽力解析)',
      desc: '解压 gzip 后的 .prproj 尽力提取序列与媒体引用（私有内部结构不保证完整）。',
      extensions: ['.prproj'],
      targetProject: true,
      params: [],
      async run(api, file) {
        return importParsed(api, await parsePrprojBestEffort(file), 'prproj');
      },
    },
  ],
};
