/**
 * example-osu-storyboard — osu! 谱面时间轴导入（.osu）与故事版导出（.osb）示例插件（API v5）。
 *
 * 零依赖单文件 ESM，纯编译层（parseOsuBeatmap / planOsb / emitOsb / buildWhitePixelPng /
 * sampleCurveToOsb / relinkPending）可直接脱离 DOM 单测。
 *
 * - 导入（.osu，targetProject: true）：解析元数据、红线 BPM、绿线 Kiai、Break、书签、背景与音频，
 *   写入工程节奏网格、节拍标记与分段，未匹配素材记入插件状态供一键重连。
 * - 导出（.osb，file / zip / directory）：两阶段编译，支持 image / solid（1×1 白像素）/
 *   text & subtitle（光栅化去重）/ AudioClip（Sample）/ 曲线与调制器自适应采样，
 *   以及可选的 algo / three / layout / video / EffectClip 序列帧 Animation 烘焙。
 */

const RELINK_STATE_KEY = 'pendingRelinks';
const MISSING_COLOR = '#2d3748';
const PIXEL_REL_PATH = 'sb/pixel.png';
const UNSUPPORTED_BLENDS = new Set([
  'multiply', 'screen', 'overlay', 'difference', 'exclusion', 'subtract',
]);

/* ----------------------------------------------------------- 基础工具 */

function baseName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^"(.*)"$/, '$1');
  const parts = cleaned.split(/[\\/]/);
  return (parts[parts.length - 1] || '').trim();
}

function normKey(name) {
  return baseName(name).toLowerCase();
}

function safeFileStem(name) {
  const s = String(name || 'storyboard').replace(/[\\/:*?"<>|]+/g, '_').trim();
  return s || 'storyboard';
}

function safeAssetName(name, fallback = 'asset.png') {
  const b = baseName(name);
  const cleaned = (b || fallback).replace(/[\\/:*?"<>|]+/g, '_').trim();
  return cleaned || fallback;
}

function fmtNum(v, digits = 3) {
  const n = Number(v);
  if (!Number.isFinite(n)) return '0';
  const r = Number(n.toFixed(digits));
  return Object.is(r, -0) ? '0' : String(r);
}

function fmtMs(tSec, offsetMs = 0) {
  return Math.round((Number(tSec) || 0) * 1000) + Math.round(Number(offsetMs) || 0);
}

function parseHexRgb(hex) {
  if (typeof hex !== 'string') return [255, 255, 255];
  const s = hex.trim().replace(/^#/, '');
  if (s.length === 3) {
    return [
      parseInt(s[0] + s[0], 16) || 0,
      parseInt(s[1] + s[1], 16) || 0,
      parseInt(s[2] + s[2], 16) || 0,
    ];
  }
  if (s.length >= 6) {
    return [
      parseInt(s.slice(0, 2), 16) || 0,
      parseInt(s.slice(2, 4), 16) || 0,
      parseInt(s.slice(4, 6), 16) || 0,
    ];
  }
  return [255, 255, 255];
}

function fnv1aHex(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function parseSizeOption(raw) {
  const m = /^(\d+)x(\d+)$/.exec(String(raw || '480x270'));
  if (!m) return { w: 480, h: 270 };
  return { w: Math.max(16, Number(m[1])), h: Math.max(16, Number(m[2])) };
}

function playfieldSpec(mode) {
  if (mode === 'standard') {
    return { mode: 'standard', xMin: 0, width: 640, height: 480 };
  }
  return { mode: 'widescreen', xMin: -107, width: 854, height: 480 };
}

function uvToOsu(x, y, pf) {
  return {
    x: pf.xMin + (Number.isFinite(x) ? x : 0.5) * pf.width,
    y: (1 - (Number.isFinite(y) ? y : 0.5)) * pf.height,
  };
}

function drawSizeForFit(fit, frameW, frameH, srcW, srcH, sx = 1, sy = 1) {
  const sw = srcW > 0 ? srcW : frameW;
  const sh = srcH > 0 ? srcH : frameH;
  const asx = Math.abs(Number.isFinite(sx) ? sx : 1);
  const asy = Math.abs(Number.isFinite(sy) ? sy : 1);
  if (fit === 'stretch') {
    return { w: frameW * asx, h: frameH * asy, scaleX: (frameW / sw) * asx, scaleY: (frameH / sh) * asy };
  }
  const baseScale = fit === 'cover'
    ? Math.max(frameW / sw, frameH / sh)
    : Math.min(frameW / sw, frameH / sh);
  return {
    w: sw * baseScale * asx,
    h: sh * baseScale * asy,
    scaleX: baseScale * asx,
    scaleY: baseScale * asy,
  };
}

function layerForVisualTrack(index, total, name = '') {
  const lower = String(name || '').toLowerCase();
  if (lower.includes('overlay')) return 'Overlay';
  if (lower.includes('foreground') || lower === 'fg') return 'Foreground';
  if (lower.includes('background') || lower === 'bg') return 'Background';
  if (total <= 1) return 'Background';
  if (total === 2) return index === 0 ? 'Background' : 'Foreground';
  if (index === 0) return 'Background';
  if (index === total - 1) return 'Overlay';
  return 'Foreground';
}

function indexAssetsByBase(api) {
  const map = new Map();
  for (const asset of api.assets.list()) {
    const key = normKey(asset.name);
    if (key && !map.has(key)) map.set(key, asset);
  }
  return map;
}

function isBakedClipType(clip) {
  if (clip.kind === 'effect') return true;
  if (clip.kind !== 'source') return false;
  const t = clip.source?.type;
  return t === 'algo' || t === 'three' || t === 'layout' || t === 'video';
}

function gainDbToOsuVolume(gainDb) {
  const db = Number.isFinite(gainDb) ? gainDb : 0;
  const linear = Math.pow(10, db / 20);
  return Math.max(0, Math.min(100, Math.round(linear * 100)));
}

/* ------------------------------------------------ 1×1 白色 PNG 生成 */

let crcTableCache = null;

function crc32(bytes) {
  if (!crcTableCache) {
    crcTableCache = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      crcTableCache[i] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crcTableCache[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function writeU32BE(buf, offset, val) {
  buf[offset] = (val >>> 24) & 0xff;
  buf[offset + 1] = (val >>> 16) & 0xff;
  buf[offset + 2] = (val >>> 8) & 0xff;
  buf[offset + 3] = val & 0xff;
}

function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  writeU32BE(out, 8 + data.length, crc);
  return out;
}

/** 生成合法的 1×1 白色 RGBA PNG（stored deflate，无外部依赖）。 */
export function buildWhitePixelPng() {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  writeU32BE(ihdr, 0, 1);
  writeU32BE(ihdr, 4, 1);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // 过滤字节 0 + RGBA (255,255,255,255)
  const raw = new Uint8Array([0, 255, 255, 255, 255]);
  const adler = adler32(raw);
  // zlib header (0x78 0x01) + stored deflate block (5 bytes) + adler32 (4 bytes)
  const idat = new Uint8Array(2 + 1 + 4 + raw.length + 4);
  idat[0] = 0x78;
  idat[1] = 0x01;
  idat[2] = 0x01; // BFINAL=1, BTYPE=00 (stored)
  idat[3] = raw.length & 0xff;
  idat[4] = (raw.length >>> 8) & 0xff;
  idat[5] = (~raw.length) & 0xff;
  idat[6] = ((~raw.length) >>> 8) & 0xff;
  idat.set(raw, 7);
  writeU32BE(idat, 7 + raw.length, adler);

  const cIhdr = pngChunk('IHDR', ihdr);
  const cIdat = pngChunk('IDAT', idat);
  const cIend = pngChunk('IEND', new Uint8Array(0));

  const out = new Uint8Array(sig.length + cIhdr.length + cIdat.length + cIend.length);
  let pos = 0;
  out.set(sig, pos); pos += sig.length;
  out.set(cIhdr, pos); pos += cIhdr.length;
  out.set(cIdat, pos); pos += cIdat.length;
  out.set(cIend, pos);
  return out;
}

/* ----------------------------------------------------- .osu 谱面解析 */

export function parseOsuBeatmap(text) {
  const cleaned = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = cleaned.split('\n');
  const result = {
    general: {
      audioFilename: '',
      audioLeadInMs: 0,
      previewTimeMs: -1,
    },
    metadata: {
      title: '',
      titleUnicode: '',
      artist: '',
      artistUnicode: '',
      creator: '',
      version: '',
    },
    bookmarksMs: [],
    background: null,
    breaks: [],
    timingPoints: [],
    uninheritedTimingPoints: [],
    kiaiRanges: [],
    hitObjects: [],
    primaryBeatGrid: { bpm: 120, offset: 0, beatsPerBar: 4 },
    durationSec: 60,
  };

  let section = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('//')) continue;
    const secMatch = /^\[([A-Za-z]+)\]$/.exec(line);
    if (secMatch) {
      section = secMatch[1];
      continue;
    }

    if (section === 'General') {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k === 'AudioFilename') result.general.audioFilename = v;
      else if (k === 'AudioLeadIn') result.general.audioLeadInMs = Number(v) || 0;
      else if (k === 'PreviewTime') result.general.previewTimeMs = Number.isFinite(Number(v)) ? Number(v) : -1;
    } else if (section === 'Editor') {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k === 'Bookmarks' && v) {
        result.bookmarksMs = v
          .split(',')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isFinite(n) && n >= 0);
      }
    } else if (section === 'Metadata') {
      const idx = line.indexOf(':');
      if (idx < 0) continue;
      const k = line.slice(0, idx).trim();
      const v = line.slice(idx + 1).trim();
      if (k === 'Title') result.metadata.title = v;
      else if (k === 'TitleUnicode') result.metadata.titleUnicode = v;
      else if (k === 'Artist') result.metadata.artist = v;
      else if (k === 'ArtistUnicode') result.metadata.artistUnicode = v;
      else if (k === 'Creator') result.metadata.creator = v;
      else if (k === 'Version') result.metadata.version = v;
    } else if (section === 'Events') {
      const parts = line.split(',').map((p) => p.trim());
      if (parts[0] === '0' && parts.length >= 3) {
        const bgName = parts[2].replace(/^"(.*)"$/, '$1');
        if (bgName && !result.background) result.background = bgName;
      } else if ((parts[0] === '2' || parts[0] === 'Break') && parts.length >= 3) {
        const startMs = Number(parts[1]);
        const endMs = Number(parts[2]);
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
          result.breaks.push({ startMs, endMs });
        }
      }
    } else if (section === 'TimingPoints') {
      const parts = line.split(',').map((p) => p.trim());
      if (parts.length < 2) continue;
      const timeMs = Number(parts[0]);
      const beatLength = Number(parts[1]);
      const meter = Math.max(1, Math.round(Number(parts[2]) || 4));
      const uninherited = parts.length >= 7 ? Number(parts[6]) === 1 : beatLength > 0;
      const effects = parts.length >= 8 ? (Number(parts[7]) || 0) : 0;
      if (!Number.isFinite(timeMs) || !Number.isFinite(beatLength)) continue;
      const tp = {
        timeMs,
        beatLength,
        meter,
        uninherited,
        effects,
        kiai: (effects & 1) !== 0,
        bpm: uninherited && beatLength > 0 ? 60000 / beatLength : null,
      };
      result.timingPoints.push(tp);
      if (uninherited && beatLength > 0) result.uninheritedTimingPoints.push(tp);
    } else if (section === 'HitObjects') {
      const parts = line.split(',').map((p) => p.trim());
      if (parts.length < 4) continue;
      const x = Number(parts[0]);
      const y = Number(parts[1]);
      const timeMs = Number(parts[2]);
      const type = Number(parts[3]) || 0;
      if (!Number.isFinite(timeMs)) continue;
      result.hitObjects.push({
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
        timeMs,
        type,
        newCombo: (type & 4) !== 0,
      });
    }
  }

  result.timingPoints.sort((a, b) => a.timeMs - b.timeMs);
  result.uninheritedTimingPoints.sort((a, b) => a.timeMs - b.timeMs);
  result.hitObjects.sort((a, b) => a.timeMs - b.timeMs);

  // Kiai 状态区间提取
  let kiaiStart = null;
  for (const tp of result.timingPoints) {
    if (tp.kiai && kiaiStart === null) {
      kiaiStart = tp.timeMs;
    } else if (!tp.kiai && kiaiStart !== null) {
      if (tp.timeMs > kiaiStart) result.kiaiRanges.push({ startMs: kiaiStart, endMs: tp.timeMs });
      kiaiStart = null;
    }
  }
  if (kiaiStart !== null) {
    const lastHit = result.hitObjects.length ? result.hitObjects[result.hitObjects.length - 1].timeMs : kiaiStart;
    result.kiaiRanges.push({ startMs: kiaiStart, endMs: Math.max(kiaiStart, lastHit) });
  }

  // 估算工程时长
  let maxMs = 10000;
  for (const b of result.bookmarksMs) if (b > maxMs) maxMs = b;
  for (const br of result.breaks) if (br.endMs > maxMs) maxMs = br.endMs;
  for (const tp of result.timingPoints) if (tp.timeMs > maxMs) maxMs = tp.timeMs;
  for (const h of result.hitObjects) if (h.timeMs > maxMs) maxMs = h.timeMs;
  result.durationSec = Math.max(1, Math.ceil((maxMs + 2000) / 1000));

  // 主 BPM：优先按红线持续时长选取常规区间（5 < bpm < 1000）内占比最长的一条，避免 1 BPM 等特效红线干扰
  if (result.uninheritedTimingPoints.length > 0) {
    const reds = result.uninheritedTimingPoints;
    const candidates = reds.map((tp, idx) => {
      const nextMs = idx + 1 < reds.length ? reds[idx + 1].timeMs : maxMs;
      return { tp, durMs: Math.max(0, nextMs - tp.timeMs) };
    });
    const normal = candidates.filter((c) => c.tp.bpm > 5 && c.tp.bpm < 1000);
    const pool = normal.length > 0 ? normal : candidates;
    let best = pool[0];
    for (const c of pool) {
      if (c.durMs > best.durMs) best = c;
    }
    result.primaryBeatGrid = {
      bpm: Math.max(1, Math.round(best.tp.bpm * 1000) / 1000),
      offset: Math.round(best.tp.timeMs) / 1000,
      beatsPerBar: best.tp.meter || 4,
    };
  }

  return result;
}

function collectBeatMarksSec(parsed, source) {
  const msList = [];
  if (source === 'bookmarks-timing') {
    for (const ms of parsed.bookmarksMs) msList.push(ms);
    for (const tp of parsed.uninheritedTimingPoints) msList.push(tp.timeMs);
  } else if (source === 'new-combos') {
    for (const h of parsed.hitObjects) if (h.newCombo) msList.push(h.timeMs);
  } else if (source === 'all-hits') {
    for (const h of parsed.hitObjects) msList.push(h.timeMs);
  } else if (source === 'none') {
    return [];
  }
  const secs = msList
    .filter((ms) => Number.isFinite(ms) && ms >= 0)
    .map((ms) => Math.round(ms) / 1000)
    .sort((a, b) => a - b);
  const dedup = [];
  for (const s of secs) {
    if (dedup.length === 0 || Math.abs(s - dedup[dedup.length - 1]) > 0.001) {
      dedup.push(s);
    }
  }
  return dedup;
}

async function importOsuIntoProject(api, parsed, args = {}) {
  const beatMarksSource = typeof args.beatMarksSource === 'string' ? args.beatMarksSource : 'bookmarks-timing';
  const importKiai = args.importKiaiSections === undefined ? true : Boolean(args.importKiaiSections);
  const bindMedia = args.bindAudioAndBg === undefined ? true : Boolean(args.bindAudioAndBg);

  const title = parsed.metadata.titleUnicode || parsed.metadata.title || 'osu! Beatmap';
  const artist = parsed.metadata.artistUnicode || parsed.metadata.artist || '';
  const projectName = artist ? `${artist} - ${title}` : title;

  const assetsByBase = indexAssetsByBase(api);
  const prevPending = api.state.get(RELINK_STATE_KEY);
  const pending = Array.isArray(prevPending) ? [...prevPending] : [];
  let audioBound = false;
  let bgBound = false;
  let missingCount = 0;

  const beatMarks = collectBeatMarksSec(parsed, beatMarksSource);

  await api.transaction('Import osu! beatmap', async () => {
    await api.timeline.command('set_project', {
      name: projectName,
      duration: parsed.durationSec,
      beatGrid: parsed.primaryBeatGrid,
    });

    await api.timeline.command('set_beat_marks', { marks: beatMarks });

    // 分段：二次红线变速 / Kiai / Break，按时间升序去重
    const sectionItems = [];
    for (let i = 1; i < parsed.uninheritedTimingPoints.length; i++) {
      const tp = parsed.uninheritedTimingPoints[i];
      if (tp.timeMs >= 0 && tp.bpm) {
        sectionItems.push({ start: tp.timeMs / 1000, name: `BPM ${Math.round(tp.bpm * 10) / 10}` });
      }
    }
    if (importKiai) {
      parsed.kiaiRanges.forEach((kr, idx) => {
        if (kr.startMs >= 0) {
          sectionItems.push({
            start: kr.startMs / 1000,
            name: parsed.kiaiRanges.length > 1 ? `Kiai ${idx + 1}` : 'Kiai',
          });
        }
      });
    }
    parsed.breaks.forEach((br, idx) => {
      if (br.startMs >= 0) {
        sectionItems.push({
          start: br.startMs / 1000,
          name: parsed.breaks.length > 1 ? `Break ${idx + 1}` : 'Break',
        });
      }
    });
    sectionItems.sort((a, b) => a.start - b.start);
    const seenStarts = new Set();
    for (const sec of sectionItems) {
      const key = Math.round(sec.start * 100);
      if (seenStarts.has(key)) continue;
      seenStarts.add(key);
      await api.timeline.command('edit_sections', {
        op: 'add',
        start: Math.max(0, sec.start),
        name: sec.name,
      });
    }

    if (bindMedia && parsed.background) {
      const trRes = await api.timeline.command('add_track', { kind: 'visual', name: 'Background' });
      const bgTrackId = trRes.trackId;
      const matchedBg = assetsByBase.get(normKey(parsed.background));
      if (matchedBg && matchedBg.kind === 'image') {
        await api.timeline.command('add_clip', {
          trackId: bgTrackId,
          kind: 'image',
          start: 0,
          end: parsed.durationSec,
          assetId: matchedBg.id,
          label: baseName(parsed.background),
          fit: 'cover',
        });
        bgBound = true;
      } else {
        const res = await api.timeline.command('add_clip', {
          trackId: bgTrackId,
          kind: 'solid',
          start: 0,
          end: parsed.durationSec,
          color: MISSING_COLOR,
          label: `[缺失] ${baseName(parsed.background)}`,
          fit: 'cover',
        });
        pending.push({
          type: 'visual',
          clipId: res.clipId,
          trackId: bgTrackId,
          start: 0,
          end: parsed.durationSec,
          refName: baseName(parsed.background),
          label: baseName(parsed.background),
        });
        missingCount++;
      }
    }

    if (bindMedia && parsed.general.audioFilename) {
      const audioName = baseName(parsed.general.audioFilename);
      const matchedAudio = assetsByBase.get(normKey(audioName));
      if (matchedAudio && (matchedAudio.kind === 'audio' || (matchedAudio.kind === 'video' && matchedAudio.hasAudio !== false))) {
        const trRes = await api.timeline.command('add_track', { kind: 'audio', name: 'Audio' });
        await api.timeline.command('add_clip', {
          trackId: trRes.trackId,
          kind: 'audio',
          start: 0,
          end: parsed.durationSec,
          assetId: matchedAudio.id,
          srcIn: 0,
          label: audioName,
        });
        audioBound = true;
      } else {
        pending.push({
          type: 'audio',
          trackId: null,
          start: 0,
          end: parsed.durationSec,
          refName: audioName,
          label: audioName,
        });
        missingCount++;
      }
    }
  });

  api.state.set(RELINK_STATE_KEY, pending);
  return {
    projectName,
    bpm: parsed.primaryBeatGrid.bpm,
    offsetSec: parsed.primaryBeatGrid.offset,
    beatMarks: beatMarks.length,
    kiaiSections: importKiai ? parsed.kiaiRanges.length : 0,
    breaks: parsed.breaks.length,
    audioBound,
    bgBound,
    missing: missingCount,
  };
}

/* ----------------------------------------------------- .osb 故事版解析 */

const OSB_LAYER_BY_INDEX = ['Background', 'Fail', 'Pass', 'Foreground', 'Overlay'];
const OSB_LAYER_MAP = {
  '0': 'Background',
  background: 'Background',
  '1': 'Fail',
  fail: 'Fail',
  '2': 'Pass',
  pass: 'Pass',
  '3': 'Foreground',
  foreground: 'Foreground',
  '4': 'Overlay',
  overlay: 'Overlay',
};
const OSB_ORIGIN_MAP = {
  '0': 'TopLeft',
  topleft: 'TopLeft',
  '1': 'TopCentre',
  topcentre: 'TopCentre',
  '2': 'TopRight',
  topright: 'TopRight',
  '3': 'CentreLeft',
  centreleft: 'CentreLeft',
  '4': 'Centre',
  centre: 'Centre',
  '5': 'CentreRight',
  centreright: 'CentreRight',
  '6': 'BottomLeft',
  bottomleft: 'BottomLeft',
  '7': 'BottomCentre',
  bottomcentre: 'BottomCentre',
  '8': 'BottomRight',
  bottomright: 'BottomRight',
  '9': 'Custom',
  custom: 'Custom',
};

function stripQuotes(s) {
  return String(s || '').trim().replace(/^"(.*)"$/, '$1');
}

function normalizeOsbLayer(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  return OSB_LAYER_MAP[key] || 'Foreground';
}

function normalizeOsbOrigin(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  return OSB_ORIGIN_MAP[key] || 'Centre';
}

function countIndent(line) {
  let n = 0;
  while (n < line.length && (line[n] === ' ' || line[n] === '_')) n++;
  return n;
}

function applyOsbVariables(line, sortedVarEntries) {
  if (!sortedVarEntries.length || line.indexOf('$') === -1) return line;
  let out = line;
  for (const [k, v] of sortedVarEntries) {
    if (out.includes(k)) out = out.split(k).join(v);
  }
  return out;
}

function parseOsbCommandLine(trimmed) {
  const parts = trimmed.split(',').map((p) => p.trim());
  if (parts.length < 2) return null;
  const type = parts[0];

  if (type === 'L') {
    const startTime = Number(parts[1]);
    const loopCount = Number(parts[2]);
    if (!Number.isFinite(startTime) || !Number.isFinite(loopCount)) return null;
    return { type: 'L', startTime, loopCount: Math.max(0, Math.floor(loopCount)) };
  }
  if (type === 'T') {
    const triggerType = parts[1] || '';
    const startTime = Number(parts[2]);
    const endTime = parts[3] === '' || parts[3] === undefined ? startTime : Number(parts[3]);
    return {
      type: 'T',
      triggerType,
      startTime: Number.isFinite(startTime) ? startTime : 0,
      endTime: Number.isFinite(endTime) ? endTime : 0,
    };
  }

  if (!['F', 'M', 'MX', 'MY', 'S', 'V', 'R', 'C', 'P'].includes(type)) return null;
  if (parts.length < 5) return null;
  const easing = Math.max(0, Math.round(Number(parts[1]) || 0));
  const startTime = Number(parts[2]);
  if (!Number.isFinite(startTime)) return null;
  const endTime = parts[3] === '' || parts[3] === undefined ? startTime : Number(parts[3]);
  if (!Number.isFinite(endTime)) return null;
  const args = parts.slice(4);

  if (type === 'P') {
    const param = String(args[0] || '').toUpperCase();
    if (!['H', 'V', 'A'].includes(param)) return null;
    return [{ type, easing, startTime, endTime, param }];
  }

  const nums = args.map((x) => (x === '' ? NaN : Number(x)));
  const stride = type === 'C' ? 3 : (type === 'M' || type === 'V') ? 2 : 1;
  const validNums = nums.filter((n) => Number.isFinite(n));
  if (validNums.length < stride) return null;

  const readVec = (offset) => validNums.slice(offset, offset + stride);
  if (validNums.length === stride) {
    const v0 = readVec(0);
    return [{ type, easing, startTime, endTime, startVals: v0, endVals: v0 }];
  }
  const out = [];
  const segDur = endTime - startTime;
  const segCount = Math.floor(validNums.length / stride) - 1;
  for (let i = 0; i < segCount; i++) {
    const v0 = readVec(i * stride);
    const v1 = readVec((i + 1) * stride);
    out.push({
      type,
      easing,
      startTime: startTime + i * segDur,
      endTime: startTime + (i + 1) * segDur,
      startVals: v0,
      endVals: v1,
    });
  }
  return out;
}

function firstAnimFramePath(rawPath) {
  const cleaned = stripQuotes(rawPath).replace(/\\/g, '/');
  const dot = cleaned.lastIndexOf('.');
  const slash = cleaned.lastIndexOf('/');
  if (dot > slash) {
    return `${cleaned.slice(0, dot)}0${cleaned.slice(dot)}`;
  }
  return `${cleaned}0`;
}

/**
 * 解析标准 `.osb` 或 `.osu` 内嵌的 `[Variables]` 与 `[Events]` 故事版。
 */
export function parseOsb(text) {
  const cleaned = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = cleaned.split('\n');
  const variables = new Map();
  const sprites = [];
  const samples = [];
  const warnings = [];
  let loopExpandedCount = 0;
  let triggerSkippedCount = 0;

  // 第一遍：收集 [Variables]
  let section = '';
  for (const rawLine of lines) {
    const t = rawLine.trim();
    if (!t || t.startsWith('//')) continue;
    const secMatch = /^\[([A-Za-z]+)\]$/.exec(t);
    if (secMatch) {
      section = secMatch[1];
      continue;
    }
    if (section === 'Variables') {
      const eq = t.indexOf('=');
      if (eq > 0 && t.startsWith('$')) {
        const key = t.slice(0, eq).trim();
        const val = t.slice(eq + 1).trim();
        if (key) variables.set(key, val);
      }
    }
  }
  // 有界多轮展开变量互引（如 $s=$sb/extra）
  for (let pass = 0; pass < 4; pass++) {
    const entries = [...variables.entries()].sort((a, b) => b[0].length - a[0].length);
    let changed = false;
    for (const [k, v] of entries) {
      let next = v;
      for (const [ok, ov] of entries) {
        if (ok !== k && next.includes(ok)) next = next.split(ok).join(ov);
      }
      if (next !== v) {
        variables.set(k, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const sortedVarEntries = [...variables.entries()].sort((a, b) => b[0].length - a[0].length);

  // 第二遍：解析 [Events]
  section = '';
  let current = null;
  let activeLoop = null;
  let activeTrigger = null;

  const flushLoop = () => {
    if (!activeLoop || !current) {
      activeLoop = null;
      return;
    }
    const { startTime, loopCount, children } = activeLoop;
    activeLoop = null;
    if (children.length === 0 || loopCount <= 0) return;
    let loopDur = 0;
    for (const ch of children) {
      if (ch.endTime > loopDur) loopDur = ch.endTime;
    }
    const capped = Math.min(loopCount, 200);
    if (loopCount > 200) {
      warnings.push({
        code: 'loop-capped',
        message: `循环次数 ${loopCount} 超出上限 200，已截断。`,
      });
    }
    for (let i = 0; i < capped; i++) {
      const shift = startTime + i * loopDur;
      for (const ch of children) {
        current.commands.push({
          ...ch,
          startTime: ch.startTime + shift,
          endTime: ch.endTime + shift,
        });
      }
    }
    loopExpandedCount++;
  };

  const finalizeCurrent = () => {
    flushLoop();
    activeTrigger = null;
    if (!current) return;
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const cmd of current.commands) {
      if (cmd.startTime < minStart) minStart = cmd.startTime;
      if (cmd.endTime > maxEnd) maxEnd = cmd.endTime;
    }
    if (Number.isFinite(minStart) && Number.isFinite(maxEnd)) {
      current.minStartMs = minStart;
      current.maxEndMs = maxEnd;
    } else {
      current.minStartMs = null;
      current.maxEndMs = null;
      warnings.push({
        code: 'sprite-no-commands',
        message: `Sprite "${current.path}" 无有效指令，已跳过。`,
      });
    }
    sprites.push(current);
    current = null;
  };

  for (const rawLine of lines) {
    if (!rawLine || /^\s*$/.test(rawLine) || /^\s*\/\//.test(rawLine)) continue;
    const trimmedRaw = rawLine.trim();
    const secMatch = /^\[([A-Za-z]+)\]$/.exec(trimmedRaw);
    if (secMatch) {
      finalizeCurrent();
      section = secMatch[1];
      continue;
    }
    if (section !== 'Events') continue;

    const line = applyOsbVariables(rawLine, sortedVarEntries);
    const indent = countIndent(line);
    const trimmed = line.slice(indent).trim();
    if (!trimmed || trimmed.startsWith('//')) continue;

    if (indent === 0) {
      finalizeCurrent();
      const parts = trimmed.split(',').map((p) => p.trim());
      const head = parts[0];
      if ((head === 'Sprite' || head === '4') && parts.length >= 6) {
        current = {
          kind: 'sprite',
          layer: normalizeOsbLayer(parts[1]),
          origin: normalizeOsbOrigin(parts[2]),
          path: stripQuotes(parts[3]).replace(/\\/g, '/'),
          x: Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 320,
          y: Number.isFinite(Number(parts[5])) ? Number(parts[5]) : 240,
          commands: [],
          minStartMs: null,
          maxEndMs: null,
        };
      } else if ((head === 'Animation' || head === '6') && parts.length >= 8) {
        const animPath = stripQuotes(parts[3]).replace(/\\/g, '/');
        current = {
          kind: 'animation',
          layer: normalizeOsbLayer(parts[1]),
          origin: normalizeOsbOrigin(parts[2]),
          path: animPath,
          firstFramePath: firstAnimFramePath(animPath),
          x: Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 320,
          y: Number.isFinite(Number(parts[5])) ? Number(parts[5]) : 240,
          frameCount: Math.max(1, Math.round(Number(parts[6]) || 1)),
          frameDelay: Math.max(1, Number(parts[7]) || 100),
          loopType: parts[8] || 'LoopForever',
          commands: [],
          minStartMs: null,
          maxEndMs: null,
        };
      } else if ((head === 'Sample' || head === '5') && parts.length >= 4) {
        const timeMs = Number(parts[1]);
        if (Number.isFinite(timeMs)) {
          samples.push({
            timeMs,
            layer: Number(parts[2]) || 0,
            path: stripQuotes(parts[3]).replace(/\\/g, '/'),
            volume: parts[4] !== undefined && Number.isFinite(Number(parts[4])) ? Number(parts[4]) : 100,
          });
        }
      }
      continue;
    }

    if (!current) continue;

    if (activeLoop && indent <= activeLoop.indent) {
      flushLoop();
    }
    if (activeTrigger && indent <= activeTrigger.indent) {
      activeTrigger = null;
    }
    if (activeTrigger && indent > activeTrigger.indent) {
      continue;
    }

    const parsed = parseOsbCommandLine(trimmed);
    if (!parsed) continue;
    if (!Array.isArray(parsed)) {
      if (parsed.type === 'L') {
        flushLoop();
        activeLoop = {
          indent,
          startTime: parsed.startTime,
          loopCount: parsed.loopCount,
          children: [],
        };
      } else if (parsed.type === 'T') {
        flushLoop();
        activeTrigger = { indent };
        triggerSkippedCount++;
        warnings.push({
          code: 'trigger-skipped',
          message: `跳过游戏触发器 T,${parsed.triggerType}（${current.path}）。`,
        });
      }
      continue;
    }

    if (activeLoop && indent > activeLoop.indent) {
      activeLoop.children.push(...parsed);
    } else {
      current.commands.push(...parsed);
    }
  }
  finalizeCurrent();

  const varsObj = {};
  for (const [k, v] of variables.entries()) varsObj[k] = v;
  const animCount = sprites.filter((s) => s.kind === 'animation').length;
  return {
    variables: varsObj,
    sprites,
    samples,
    warnings,
    stats: {
      spriteCount: sprites.length - animCount,
      animationCount: animCount,
      sampleCount: samples.length,
      loopExpandedCount,
      triggerSkippedCount,
    },
  };
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`;
}

export function buildMonotonicKeys(points, clipStartSec) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const indexed = points.map((p, idx) => ({
    t: Math.max(0, Number(p.tSec) - clipStartSec),
    v: Number(p.v),
    interp: p.interp === 'linear' ? 'linear' : p.interp === 'step' ? 'step' : 'smooth',
    idx,
  }));
  indexed.sort((a, b) => (a.t !== b.t ? a.t - b.t : a.idx - b.idx));

  const out = [];
  for (const pt of indexed) {
    if (!Number.isFinite(pt.t) || !Number.isFinite(pt.v)) continue;
    const tRounded = Number(pt.t.toFixed(4));
    const vRounded = Number(pt.v.toFixed(5));
    const prev = out[out.length - 1];
    if (prev && tRounded <= prev.t + 1e-6) {
      if (Math.abs(vRounded - prev.v) < 1e-6) {
        prev.interp = pt.interp;
        continue;
      }
      out.push({ t: Number((prev.t + 0.001).toFixed(4)), v: vRounded, interp: pt.interp });
    } else {
      out.push({ t: tRounded, v: vRounded, interp: pt.interp });
    }
  }
  return out;
}

function hasVaryingValues(keys) {
  if (keys.length < 2) return false;
  const v0 = keys[0].v;
  return keys.some((k) => Math.abs(k.v - v0) > 1e-5);
}

function easingToInterp(easing) {
  return Number(easing) === 0 ? 'linear' : 'smooth';
}

function extractSpriteProps(sp, pf, offsetMs, matchedAsset) {
  const cmds = sp.commands || [];
  const startMs = sp.minStartMs;
  const endMs = sp.maxEndMs;
  const startSec = Math.max(0, (startMs - offsetMs) / 1000);
  const rawEndSec = Math.max(startSec, (endMs - offsetMs) / 1000);
  const endSec = rawEndSec > startSec + 0.001 ? rawEndSec : startSec + 0.05;

  const isPixelRef = normKey(sp.path) === 'pixel.png';
  const hasC = cmds.some((c) => c.type === 'C');
  const hasV = cmds.some((c) => c.type === 'V');
  const isSolid = isPixelRef && !matchedAsset && (hasC || hasV);

  let blend = 'normal';
  let flipX = false;
  let flipY = false;
  for (const c of cmds) {
    if (c.type === 'P') {
      if (c.param === 'A') blend = 'add';
      else if (c.param === 'H') flipX = true;
      else if (c.param === 'V') flipY = true;
    }
  }

  let color = MISSING_COLOR;
  const firstC = cmds.find((c) => c.type === 'C');
  if (firstC) {
    color = rgbToHex(firstC.startVals[0], firstC.startVals[1], firstC.startVals[2]);
  } else if (isSolid) {
    color = '#ffffff';
  }

  // 计算基准缩放因子
  let scaleDivX = 1;
  let scaleDivY = 1;
  let fit = 'contain';
  if (isSolid) {
    fit = 'stretch';
    scaleDivX = pf.width;
    scaleDivY = pf.height;
  } else if (matchedAsset && matchedAsset.size?.w > 0 && matchedAsset.size?.h > 0) {
    fit = 'contain';
    const baseScale = Math.min(pf.width / matchedAsset.size.w, pf.height / matchedAsset.size.h);
    scaleDivX = baseScale > 0 ? baseScale : 1;
    scaleDivY = baseScale > 0 ? baseScale : 1;
  }

  const signX = flipX ? -1 : 1;
  const signY = flipY ? -1 : 1;

  const fPts = [];
  const xPts = [];
  const yPts = [];
  const sxPts = [];
  const syPts = [];
  const rotPts = [];

  for (const c of cmds) {
    const t0 = Math.max(0, (c.startTime - offsetMs) / 1000);
    const t1 = Math.max(t0, (c.endTime - offsetMs) / 1000);
    const interp = easingToInterp(c.easing);
    if (c.type === 'F') {
      fPts.push({ tSec: t0, v: Math.max(0, Math.min(1, c.startVals[0])), interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6) {
        fPts.push({ tSec: t1, v: Math.max(0, Math.min(1, c.endVals[0])), interp: 'linear' });
      }
    } else if (c.type === 'M') {
      xPts.push({ tSec: t0, v: (c.startVals[0] - pf.xMin) / pf.width, interp });
      yPts.push({ tSec: t0, v: 1 - c.startVals[1] / pf.height, interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6 || Math.abs(c.endVals[1] - c.startVals[1]) > 1e-6) {
        xPts.push({ tSec: t1, v: (c.endVals[0] - pf.xMin) / pf.width, interp: 'linear' });
        yPts.push({ tSec: t1, v: 1 - c.endVals[1] / pf.height, interp: 'linear' });
      }
    } else if (c.type === 'MX') {
      xPts.push({ tSec: t0, v: (c.startVals[0] - pf.xMin) / pf.width, interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6) {
        xPts.push({ tSec: t1, v: (c.endVals[0] - pf.xMin) / pf.width, interp: 'linear' });
      }
    } else if (c.type === 'MY') {
      yPts.push({ tSec: t0, v: 1 - c.startVals[0] / pf.height, interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6) {
        yPts.push({ tSec: t1, v: 1 - c.endVals[0] / pf.height, interp: 'linear' });
      }
    } else if (c.type === 'S') {
      sxPts.push({ tSec: t0, v: signX * (c.startVals[0] / scaleDivX), interp });
      syPts.push({ tSec: t0, v: signY * (c.startVals[0] / scaleDivY), interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6) {
        sxPts.push({ tSec: t1, v: signX * (c.endVals[0] / scaleDivX), interp: 'linear' });
        syPts.push({ tSec: t1, v: signY * (c.endVals[0] / scaleDivY), interp: 'linear' });
      }
    } else if (c.type === 'V') {
      sxPts.push({ tSec: t0, v: signX * (c.startVals[0] / scaleDivX), interp });
      syPts.push({ tSec: t0, v: signY * (c.startVals[1] / scaleDivY), interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6 || Math.abs(c.endVals[1] - c.startVals[1]) > 1e-6) {
        sxPts.push({ tSec: t1, v: signX * (c.endVals[0] / scaleDivX), interp: 'linear' });
        syPts.push({ tSec: t1, v: signY * (c.endVals[1] / scaleDivY), interp: 'linear' });
      }
    } else if (c.type === 'R') {
      rotPts.push({ tSec: t0, v: -c.startVals[0], interp });
      if (t1 > t0 || Math.abs(c.endVals[0] - c.startVals[0]) > 1e-6) {
        rotPts.push({ tSec: t1, v: -c.endVals[0], interp: 'linear' });
      }
    }
  }

  const fKeys = buildMonotonicKeys(fPts, startSec);
  const xKeys = buildMonotonicKeys(xPts, startSec);
  const yKeys = buildMonotonicKeys(yPts, startSec);
  const sxKeys = buildMonotonicKeys(sxPts, startSec);
  const syKeys = buildMonotonicKeys(syPts, startSec);
  const rotKeys = buildMonotonicKeys(rotPts, startSec);

  const transform = {
    x: xKeys.length ? xKeys[0].v : (sp.x - pf.xMin) / pf.width,
    y: yKeys.length ? yKeys[0].v : 1 - sp.y / pf.height,
    sx: sxKeys.length ? sxKeys[0].v : signX * (1 / scaleDivX),
    sy: syKeys.length ? syKeys[0].v : signY * (1 / scaleDivY),
    rot: rotKeys.length ? rotKeys[0].v : 0,
  };
  const opacity = fKeys.length ? fKeys[0].v : 1;

  const curves = {};
  if (hasVaryingValues(fKeys)) curves.opacity = { mode: 'keyframe', keys: fKeys };
  if (hasVaryingValues(xKeys)) curves['transform.x'] = { mode: 'keyframe', keys: xKeys };
  if (hasVaryingValues(yKeys)) curves['transform.y'] = { mode: 'keyframe', keys: yKeys };
  if (hasVaryingValues(sxKeys)) curves['transform.sx'] = { mode: 'keyframe', keys: sxKeys };
  if (hasVaryingValues(syKeys)) curves['transform.sy'] = { mode: 'keyframe', keys: syKeys };
  if (hasVaryingValues(rotKeys)) curves['transform.rot'] = { mode: 'keyframe', keys: rotKeys };

  return {
    startSec,
    endSec,
    isSolid,
    color,
    blend,
    fit,
    opacity,
    transform,
    curves,
    flipX,
    flipY,
    hasScaleCmd: sxPts.length > 0 || syPts.length > 0,
  };
}

/**
 * 将解析后的 `.osb` 导入当前工程（保留现有工程名与节拍网格，按层无重叠分道）。
 */
export async function importOsbIntoProject(api, parsedOsb, args = {}) {
  const pf = playfieldSpec(args.playfield || 'widescreen');
  const offsetMs = Math.round(Number(args.audioOffsetMs) || 0);
  const importSamples = args.importSamples === undefined ? true : Boolean(args.importSamples);
  const maxSprites = Math.max(10, Math.min(2000, Math.round(Number(args.maxSprites) || 500)));

  const assetsByBase = indexAssetsByBase(api);
  const prevPending = api.state.get(RELINK_STATE_KEY);
  const pending = Array.isArray(prevPending) ? [...prevPending] : [];

  const validSprites = (parsedOsb.sprites || []).filter(
    (s) => Number.isFinite(s.minStartMs) && Number.isFinite(s.maxEndMs)
  );
  const truncated = Math.max(0, validSprites.length - maxSprites);
  const selectedSprites = validSprites.slice(0, maxSprites);

  let maxEndSec = 0;
  const preparedByLayer = new Map(OSB_LAYER_BY_INDEX.map((l) => [l, []]));
  for (const sp of selectedSprites) {
    const refPath = sp.kind === 'animation' ? (sp.firstFramePath || sp.path) : sp.path;
    const matched = assetsByBase.get(normKey(refPath));
    const matchedImage = matched && matched.kind === 'image' ? matched : null;
    const props = extractSpriteProps(sp, pf, offsetMs, matchedImage);
    if (props.endSec > maxEndSec) maxEndSec = props.endSec;
    const bucket = preparedByLayer.get(sp.layer) || preparedByLayer.get('Foreground');
    bucket.push({ sp, refPath, matchedImage, props });
  }

  const sampleItems = [];
  if (importSamples) {
    for (const smp of parsedOsb.samples || []) {
      const startSec = Math.max(0, (smp.timeMs - offsetMs) / 1000);
      const matched = assetsByBase.get(normKey(smp.path));
      const matchedAudio = matched && (matched.kind === 'audio' || (matched.kind === 'video' && matched.hasAudio !== false))
        ? matched
        : null;
      const dur = matchedAudio?.durationSec > 0 ? matchedAudio.durationSec : 2;
      if (startSec + dur > maxEndSec) maxEndSec = startSec + dur;
      sampleItems.push({ smp, startSec, endSec: startSec + dur, matchedAudio });
    }
  }

  let importedSprites = 0;
  let importedSamples = 0;
  let missingCount = 0;
  let trackCount = 0;

  await api.transaction('Import osu! storyboard', async () => {
    const snap = api.project.snapshot();
    if (maxEndSec > (snap?.duration ?? 0)) {
      await api.timeline.command('set_project', {
        duration: Math.ceil(maxEndSec + 1),
      });
    }

    for (const layer of OSB_LAYER_BY_INDEX) {
      const items = preparedByLayer.get(layer) || [];
      if (items.length === 0) continue;
      items.sort((a, b) => a.props.startSec - b.props.startSec);
      const lanes = [];

      for (const item of items) {
        const { sp, refPath, matchedImage, props } = item;
        let lane = lanes.find((ln) => ln.lastEnd <= props.startSec + 1e-4);
        if (!lane) {
          const laneName = lanes.length === 0 ? layer : `${layer} ${lanes.length + 1}`;
          const trRes = await api.timeline.command('add_track', { kind: 'visual', name: laneName });
          lane = { trackId: trRes.trackId, lastEnd: -Infinity };
          lanes.push(lane);
          trackCount++;
        }

        const labelBase = baseName(refPath) || 'sprite';
        let added;
        if (props.isSolid) {
          added = await api.timeline.command('add_clip', {
            trackId: lane.trackId,
            kind: 'solid',
            start: props.startSec,
            end: props.endSec,
            color: props.color,
            label: labelBase,
            fit: 'stretch',
            blend: props.blend,
            opacity: props.opacity,
          });
        } else if (matchedImage) {
          added = await api.timeline.command('add_clip', {
            trackId: lane.trackId,
            kind: 'image',
            start: props.startSec,
            end: props.endSec,
            assetId: matchedImage.id,
            label: labelBase,
            fit: 'contain',
            blend: props.blend,
            opacity: props.opacity,
          });
        } else {
          added = await api.timeline.command('add_clip', {
            trackId: lane.trackId,
            kind: 'solid',
            start: props.startSec,
            end: props.endSec,
            color: props.color,
            label: `[缺失] ${labelBase}`,
            fit: 'contain',
            blend: props.blend,
            opacity: props.opacity,
          });
          pending.push({
            type: 'visual',
            clipId: added.clipId,
            trackId: lane.trackId,
            start: props.startSec,
            end: props.endSec,
            refName: labelBase,
            label: labelBase,
            osuScaleHint: {
              playfield: pf.mode,
              flipX: props.flipX,
              flipY: props.flipY,
            },
          });
          missingCount++;
        }

        const clipId = added.clipId;
        lane.lastEnd = props.endSec;

        const tf = props.transform;
        const isDefaultTf =
          Math.abs(tf.x - 0.5) < 1e-5 &&
          Math.abs(tf.y - 0.5) < 1e-5 &&
          Math.abs(tf.sx - 1) < 1e-5 &&
          Math.abs(tf.sy - 1) < 1e-5 &&
          Math.abs(tf.rot) < 1e-5;
        if (!isDefaultTf) {
          await api.timeline.command('set_clip_props', {
            clipId,
            patch: { transform: tf },
          });
        }
        for (const [paramKey, curve] of Object.entries(props.curves)) {
          await api.timeline.command('set_curve', {
            clipId,
            param: paramKey,
            curve,
          });
        }
        importedSprites++;
      }
    }

    if (sampleItems.length > 0) {
      sampleItems.sort((a, b) => a.startSec - b.startSec);
      const audioLanes = [];
      for (const item of sampleItems) {
        const refName = baseName(item.smp.path) || 'sample.wav';
        if (!item.matchedAudio) {
          pending.push({
            type: 'audio',
            trackId: null,
            start: item.startSec,
            end: item.endSec,
            refName,
            label: refName,
          });
          missingCount++;
          continue;
        }
        let lane = audioLanes.find((ln) => ln.lastEnd <= item.startSec + 1e-4);
        if (!lane) {
          const name = audioLanes.length === 0 ? 'Audio' : `Audio ${audioLanes.length + 1}`;
          const trRes = await api.timeline.command('add_track', { kind: 'audio', name });
          lane = { trackId: trRes.trackId, lastEnd: -Infinity };
          audioLanes.push(lane);
          trackCount++;
        }
        await api.timeline.command('add_clip', {
          trackId: lane.trackId,
          kind: 'audio',
          start: item.startSec,
          end: item.endSec,
          assetId: item.matchedAudio.id,
          srcIn: 0,
          label: refName,
        });
        lane.lastEnd = item.endSec;
        importedSamples++;
      }
    }
  });

  api.state.set(RELINK_STATE_KEY, pending);
  return {
    importedSprites,
    importedSamples,
    tracksCreated: trackCount,
    missing: missingCount,
    truncated,
    warnings: parsedOsb.warnings.length,
    loopExpandedCount: parsedOsb.stats.loopExpandedCount,
    triggerSkippedCount: parsedOsb.stats.triggerSkippedCount,
  };
}

/* ------------------------------------------------- 零依赖 .osz ZIP 解包 */

async function inflateRawBytes(compressed) {
  const ds = new DecompressionStream('deflate-raw');
  const stream = new Blob([compressed]).stream().pipeThrough(ds);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * 零依赖纯 JS ZIP 读取器（支持 stored=0 与 deflate=8），返回 Map<relativePath, () => Promise<Uint8Array>>。
 */
export function readZipEntries(rawBytes) {
  const bytes = rawBytes instanceof Uint8Array ? rawBytes : new Uint8Array(rawBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 逆向查找 End of Central Directory (0x06054b50)
  const minPos = Math.max(0, bytes.length - 65557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Invalid .osz archive (missing ZIP EOCD)');

  const totalEntries = view.getUint16(eocd + 10, true);
  let offset = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder('utf-8');
  const out = new Map();

  for (let i = 0; i < totalEntries; i++) {
    if (offset + 46 > bytes.length || view.getUint32(offset, true) !== 0x02014b50) break;
    const method = view.getUint16(offset + 10, true);
    const compSize = view.getUint32(offset + 20, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    const name = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen)).replace(/\\/g, '/');
    offset += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue;
    if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const slice = bytes.subarray(dataStart, dataStart + compSize);

    out.set(name, async () => {
      if (method === 0) return slice.slice();
      if (method === 8) return inflateRawBytes(slice);
      throw new Error(`Unsupported ZIP compression method ${method} for ${name}`);
    });
  }

  return out;
}

function resolveZipMediaKey(refPath, zipByPath, zipByBase) {
  if (!refPath) return null;
  const normPath = String(refPath).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
  if (zipByPath.has(normPath)) return zipByPath.get(normPath);
  const base = normKey(refPath);
  if (base && zipByBase.has(base)) return zipByBase.get(base);
  return null;
}

async function importOszIntoProject(api, file, args = {}) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const entries = readZipEntries(bytes);
  const keys = [...entries.keys()].sort();
  const osuKeys = keys.filter((k) => /\.osu$/i.test(k));
  const osbKeys = keys.filter((k) => /\.osb$/i.test(k));
  if (osuKeys.length === 0) throw new Error('No .osu beatmap found in .osz archive');

  const diffQuery = typeof args.difficulty === 'string' ? args.difficulty.trim().toLowerCase() : '';
  const chosenOsuKey =
    (diffQuery ? osuKeys.find((k) => k.toLowerCase().includes(diffQuery)) : null) || osuKeys[0];
  const chosenOsbKey = osbKeys[0] || null;

  const decoder = new TextDecoder('utf-8');
  const osuText = decoder.decode(await entries.get(chosenOsuKey)());
  const osbText = chosenOsbKey ? decoder.decode(await entries.get(chosenOsbKey)()) : '';

  const parsedOsu = parseOsuBeatmap(osuText);
  const importSb = args.importStoryboard === undefined ? true : Boolean(args.importStoryboard);
  const maxSprites = Math.max(10, Math.min(2000, Math.round(Number(args.maxSprites) || 500)));
  const embeddedSb = importSb ? parseOsb(osuText) : null;
  const externalSb = importSb && osbText ? parseOsb(osbText) : null;

  // 只把本次导入的 .osu / .osb 实际引用的媒体导入素材池
  const importMedia = args.importReferencedMedia === undefined ? true : Boolean(args.importReferencedMedia);
  let importedAssets = 0;
  if (importMedia && typeof api.assets?.import === 'function') {
    const zipByPath = new Map();
    const zipByBase = new Map();
    for (const k of keys) {
      zipByPath.set(k.toLowerCase(), k);
      const b = normKey(k);
      if (b && !zipByBase.has(b)) zipByBase.set(b, k);
    }

    const wantedZipKeys = new Set();
    const wantRef = (ref) => {
      const k = resolveZipMediaKey(ref, zipByPath, zipByBase);
      if (k) wantedZipKeys.add(k);
    };
    if (parsedOsu.general.audioFilename) wantRef(parsedOsu.general.audioFilename);
    if (parsedOsu.background) wantRef(parsedOsu.background);

    for (const sb of [embeddedSb, externalSb]) {
      if (!sb) continue;
      const valid = (sb.sprites || [])
        .filter((s) => Number.isFinite(s.minStartMs) && Number.isFinite(s.maxEndMs))
        .slice(0, maxSprites);
      for (const sp of valid) {
        wantRef(sp.kind === 'animation' ? (sp.firstFramePath || sp.path) : sp.path);
      }
      for (const smp of sb.samples || []) {
        wantRef(smp.path);
      }
    }

    const existingBases = new Set(api.assets.list().map((a) => normKey(a.name)));
    for (const zk of wantedZipKeys) {
      const bName = baseName(zk);
      if (!bName || existingBases.has(bName.toLowerCase())) continue;
      try {
        const data = await entries.get(zk)();
        const meta = await api.assets.import({ name: bName, data });
        if (meta) {
          existingBases.add(bName.toLowerCase());
          importedAssets++;
        }
      } catch {
        /* 单个损坏或不受支持格式不阻断整包导入 */
      }
    }
  }

  const res = await importOsuIntoProject(api, parsedOsu, {
    beatMarksSource: args.beatMarksSource,
    importKiaiSections: args.importKiaiSections,
    bindAudioAndBg: 1,
  });

  if (embeddedSb && (embeddedSb.sprites.length > 0 || embeddedSb.samples.length > 0)) {
    res.embeddedStoryboard = await importOsbIntoProject(api, embeddedSb, {
      playfield: args.playfield || 'widescreen',
      maxSprites,
      importSamples: 1,
    });
  }
  if (externalSb && (externalSb.sprites.length > 0 || externalSb.samples.length > 0)) {
    res.storyboard = await importOsbIntoProject(api, externalSb, {
      playfield: args.playfield || 'widescreen',
      maxSprites,
      importSamples: 1,
    });
  }

  return {
    ...res,
    difficulty: chosenOsuKey,
    osbFile: chosenOsbKey,
    importedAssets,
  };
}

/* ------------------------------------------- 缺失素材一键重连 */

function findClipInSnapshot(snap, clipId) {
  if (!snap || !clipId) return null;
  for (const tr of snap.tracks || []) {
    for (const c of tr.clips || []) {
      if (c.id === clipId) return c;
    }
  }
  return null;
}

export async function relinkPending(api) {
  const raw = api.state.get(RELINK_STATE_KEY);
  const pending = Array.isArray(raw) ? raw : [];
  if (pending.length === 0) return { relinked: 0, remaining: 0 };

  const assetsByBase = indexAssetsByBase(api);
  const remaining = [];
  let relinked = 0;

  await api.transaction('Relink osu! media', async () => {
    for (const item of pending) {
      const asset = assetsByBase.get(normKey(item.refName));
      if (!asset) {
        remaining.push(item);
        continue;
      }
      if (item.type === 'audio' && (asset.kind === 'audio' || (asset.kind === 'video' && asset.hasAudio !== false))) {
        let trackId = item.trackId;
        if (!trackId) {
          const trRes = await api.timeline.command('add_track', { kind: 'audio', name: 'Audio' });
          trackId = trRes.trackId;
        }
        await api.timeline.command('add_clip', {
          trackId,
          kind: 'audio',
          start: item.start,
          end: item.end,
          assetId: asset.id,
          srcIn: 0,
          label: item.label || item.refName,
        });
        relinked++;
      } else if (item.type === 'visual' && asset.kind === 'image') {
        const snap = api.project.snapshot();
        const oldClip = item.clipId ? findClipInSnapshot(snap, item.clipId) : null;
        const savedTransform = oldClip?.transform ? { ...oldClip.transform } : null;
        const savedOpacity = typeof oldClip?.opacity === 'number' ? oldClip.opacity : undefined;
        const savedBlend = typeof oldClip?.blend === 'string' ? oldClip.blend : undefined;
        const savedFit = item.osuScaleHint ? 'contain' : (typeof oldClip?.fit === 'string' ? oldClip.fit : 'cover');
        const savedCurves = oldClip?.curves ? JSON.parse(JSON.stringify(oldClip.curves)) : {};

        if (item.clipId) {
          await api.timeline.command('remove_clip', { clipId: item.clipId });
        }
        const added = await api.timeline.command('add_clip', {
          trackId: item.trackId,
          kind: 'image',
          start: item.start,
          end: item.end,
          assetId: asset.id,
          label: item.label || item.refName,
          fit: savedFit,
        });

        let scaleDiv = 1;
        if (item.osuScaleHint && asset.size?.w > 0 && asset.size?.h > 0) {
          const pf = playfieldSpec(item.osuScaleHint.playfield || 'widescreen');
          scaleDiv = Math.min(pf.width / asset.size.w, pf.height / asset.size.h) || 1;
        }

        const patch = {};
        if (savedTransform) {
          patch.transform = {
            ...savedTransform,
            sx: item.osuScaleHint ? savedTransform.sx / scaleDiv : savedTransform.sx,
            sy: item.osuScaleHint ? savedTransform.sy / scaleDiv : savedTransform.sy,
          };
        }
        if (savedOpacity !== undefined) patch.opacity = savedOpacity;
        if (savedBlend !== undefined) patch.blend = savedBlend;
        patch.fit = savedFit;

        if (Object.keys(patch).length > 0) {
          await api.timeline.command('set_clip_props', {
            clipId: added.clipId,
            patch,
          });
        }
        for (const [paramKey, curve] of Object.entries(savedCurves)) {
          if (item.osuScaleHint && (paramKey === 'transform.sx' || paramKey === 'transform.sy') && Array.isArray(curve.keys)) {
            await api.timeline.command('set_curve', {
              clipId: added.clipId,
              param: paramKey,
              curve: {
                ...curve,
                keys: curve.keys.map((k) => ({ ...k, v: k.v / scaleDiv })),
              },
            });
          } else {
            await api.timeline.command('set_curve', {
              clipId: added.clipId,
              param: paramKey,
              curve,
            });
          }
        }
        relinked++;
      } else {
        remaining.push(item);
      }
    }
  });

  api.state.set(RELINK_STATE_KEY, remaining);
  return { relinked, remaining: remaining.length };
}

/* ------------------------------------------- 曲线 → osu! 指令采样 */

function evalBezier1D(p0, p1, p2, p3, u) {
  const m = 1 - u;
  return m * m * m * p0 + 3 * m * m * u * p1 + 3 * m * u * u * p2 + u * u * u * p3;
}

function evalSimpleCurvePure(curve, tLocal) {
  const keys = curve?.keys;
  if (!Array.isArray(keys) || keys.length === 0) return 0;
  if (tLocal <= keys[0].t) return keys[0].v;
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (tLocal <= b.t) {
      const dt = b.t - a.t;
      if (dt <= 1e-6) return b.v;
      const u = Math.max(0, Math.min(1, (tLocal - a.t) / dt));
      if (a.interp === 'step') return a.v;
      if (a.interp === 'smooth') {
        const s = u * u * (3 - 2 * u);
        return a.v + (b.v - a.v) * s;
      }
      if (a.interp === 'bezier') {
        const p1 = a.hOut ? a.v + a.hOut[1] : (a.handles ? a.v + (b.v - a.v) * a.handles[1] : a.v);
        const p2 = b.hIn ? b.v + b.hIn[1] : (a.handles ? a.v + (b.v - a.v) * a.handles[3] : b.v);
        return evalBezier1D(a.v, p1, p2, b.v, u);
      }
      return a.v + (b.v - a.v) * u;
    }
  }
  return keys[keys.length - 1].v;
}

function hasActiveMods(clip, paramKey) {
  const mods = clip.mods;
  if (!Array.isArray(mods)) return false;
  return mods.some((m) => m && m.enabled !== false && m.param === paramKey);
}

/**
 * 将片段单条曲线采样为 osu! 缓动线段数组：`[{ easing, t0, t1, v0, v1 }]`。
 * t0 / t1 为绝对秒；无曲线且无 fadeSec / mods 时返回空数组。
 */
export function sampleCurveToOsb(clip, paramKey, baseVal, evalApi = null, opts = {}) {
  const tStart = Number(clip.start) || 0;
  const tEnd = Number(clip.end) || tStart;
  const dur = Math.max(0, tEnd - tStart);
  const tolerance = Number(opts.tolerance) > 0 ? Number(opts.tolerance) : 0.01;
  const maxSegments = Number(opts.maxSegments) > 0 ? Number(opts.maxSegments) : 64;
  const curve = clip.curves ? clip.curves[paramKey] : null;
  const modded = hasActiveMods(clip, paramKey);
  const isComplex = Boolean(
    modded ||
    (curve && (curve.mode === 'impulse' || curve.mode === 'follower' || curve.beatAnchor))
  );

  const evalAt = (tAbs) => {
    if (evalApi && typeof evalApi.curveAt === 'function') {
      const v = evalApi.curveAt(clip.id, paramKey, tAbs, baseVal);
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    if (curve) return evalSimpleCurvePure(curve, tAbs - tStart);
    return baseVal;
  };

  // 纯 keyframe 模式且无调制器
  if (curve && !isComplex && Array.isArray(curve.keys) && curve.keys.length > 0) {
    const keys = [...curve.keys].sort((a, b) => a.t - b.t);
    const segs = [];
    if (keys[0].t > 0.001) {
      segs.push({ easing: 0, t0: tStart, t1: tStart + keys[0].t, v0: keys[0].v, v1: keys[0].v });
    }
    for (let i = 0; i < keys.length - 1; i++) {
      const a = keys[i];
      const b = keys[i + 1];
      const ta = tStart + Math.max(0, Math.min(dur, a.t));
      const tb = tStart + Math.max(0, Math.min(dur, b.t));
      if (tb <= ta + 1e-6) continue;
      if (a.interp === 'step') {
        segs.push({ easing: 0, t0: ta, t1: tb, v0: a.v, v1: a.v });
        if (Math.abs(b.v - a.v) > 1e-6) {
          segs.push({ easing: 0, t0: tb, t1: tb, v0: a.v, v1: b.v });
        }
      } else if (a.interp === 'smooth') {
        // osu! Easing 5 = QuadInOut（接近 smoothstep）
        segs.push({ easing: 5, t0: ta, t1: tb, v0: a.v, v1: b.v });
      } else if (a.interp === 'bezier') {
        subdivideSegment(segs, ta, tb, evalAt, tolerance, 4, maxSegments);
      } else {
        segs.push({ easing: 0, t0: ta, t1: tb, v0: a.v, v1: b.v });
      }
      if (segs.length >= maxSegments) break;
    }
    return segs;
  }

  // impulse / follower / beatAnchor / mods：自适应细分采样
  if (isComplex && dur > 0.001) {
    const segs = [];
    const initialSteps = Math.min(8, Math.max(1, Math.ceil(dur * 4)));
    for (let i = 0; i < initialSteps && segs.length < maxSegments; i++) {
      const ta = tStart + (dur * i) / initialSteps;
      const tb = tStart + (dur * (i + 1)) / initialSteps;
      subdivideSegment(segs, ta, tb, evalAt, tolerance, 3, maxSegments);
    }
    return segs;
  }

  return [];
}

function subdivideSegment(out, t0, t1, evalAt, tol, depth, maxSegments) {
  const v0 = evalAt(t0);
  const v1 = evalAt(t1);
  if (depth <= 0 || out.length >= maxSegments || t1 - t0 <= 0.015) {
    out.push({ easing: 0, t0, t1, v0, v1 });
    return;
  }
  const tm = (t0 + t1) * 0.5;
  const vm = evalAt(tm);
  const expected = (v0 + v1) * 0.5;
  if (Math.abs(vm - expected) <= tol) {
    out.push({ easing: 0, t0, t1, v0, v1 });
    return;
  }
  subdivideSegment(out, t0, tm, evalAt, tol, depth - 1, maxSegments);
  subdivideSegment(out, tm, t1, evalAt, tol, depth - 1, maxSegments);
}

/* --------------------------------------- 两阶段 .osb 编译器（纯） */

/**
 * 第一阶段：将工程模型编译为结构化 `.osb` 规划对象（无 DOM/GL）。
 */
export function planOsb(project, opts = {}) {
  const pf = playfieldSpec(opts.playfield || 'widescreen');
  const offsetMs = Math.round(Number(opts.audioOffsetMs) || 0);
  const bakeMode = opts.bakeMode === 'animation' ? 'animation' : 'skip';
  const bakeFps = [4, 8, 12, 15].includes(Number(opts.bakeFps)) ? Number(opts.bakeFps) : 8;
  const bakeSize = parseSizeOption(opts.bakeSize || '480x270');
  const exportSamples = Boolean(opts.exportSamples);
  const bundle = opts.bundle === undefined ? true : Boolean(opts.bundle);
  const evalApi = opts.evalApi || null;
  const frameW = project.resolution?.w || 1280;
  const frameH = project.resolution?.h || 720;

  const warnings = [];
  const sprites = [];
  const samples = [];
  const mediaRequests = [];
  const typographyRequests = [];
  const subtitleRequests = [];
  const animationRequests = [];
  let needsWhitePixel = false;

  const visualTracks = (project.tracks || []).filter((tr) => tr.kind === 'visual');
  const audioTracks = (project.tracks || []).filter((tr) => tr.kind === 'audio');

  visualTracks.forEach((tr, trackIdx) => {
    if (tr.enabled === false) return;
    const layer = layerForVisualTrack(trackIdx, visualTracks.length, tr.name);
    for (const clip of tr.clips || []) {
      if (clip.hidden === true) continue;
      const startSec = Number(clip.start) || 0;
      const endSec = Number(clip.end) || startSec;
      if (endSec <= startSec) continue;
      const startMs = fmtMs(startSec, offsetMs);
      const endMs = fmtMs(endSec, offsetMs);

      if (clip.kind === 'effect') {
        if (bakeMode === 'animation') {
          warnings.push({
            code: 'effect-clip-bake-skip',
            clipId: clip.id,
            message: `EffectClip "${clip.label || clip.id}" 无原生 .osb 等价物，请手动合并至底轨或跳过。`,
          });
        } else {
          warnings.push({
            code: 'unsupported-effect-clip',
            clipId: clip.id,
            message: `EffectClip "${clip.label || clip.id}" 在直译模式下被跳过。`,
          });
        }
        continue;
      }

      if (clip.kind !== 'source') continue;
      const srcType = clip.source?.type;

      // 属性兼容性预检告警
      if (clip.blend && UNSUPPORTED_BLENDS.has(clip.blend)) {
        warnings.push({
          code: 'unsupported-blend',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 使用混合模式 ${clip.blend}，.osb 仅支持 normal / add。`,
        });
      }
      if (clip.quad) {
        warnings.push({
          code: 'unsupported-quad',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 含四角透视变形（quad），直译模式忽略。`,
        });
      }
      if (clip.crop) {
        warnings.push({
          code: 'unsupported-crop',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 含局部裁剪（crop），直译模式忽略。`,
        });
      }
      if (clip.key) {
        warnings.push({
          code: 'unsupported-key',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 含色键抠像（key），直译模式忽略。`,
        });
      }
      if (clip.transitionIn) {
        warnings.push({
          code: 'unsupported-transition',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 含入场转场 ${clip.transitionIn.defId}，直译模式忽略。`,
        });
      }
      if (clip.transitionOut) {
        warnings.push({
          code: 'unsupported-transition',
          clipId: clip.id,
          message: `片段 "${clip.label || clip.id}" 含出场转场 ${clip.transitionOut.defId}，直译模式忽略。`,
        });
      }

      // 生成式 / 3D / 视频片段
      if (isBakedClipType(clip)) {
        if (bakeMode === 'animation') {
          const animDir = `sb/anim_${safeFileStem(clip.id)}`;
          const frameCount = Math.max(1, Math.round((endSec - startSec) * bakeFps));
          const frameTimes = [];
          let prevMs = startMs;
          let sumDelay = 0;
          for (let i = 0; i < frameCount; i++) {
            const tSec = startSec + i / bakeFps;
            const tNextMs = fmtMs(startSec + (i + 1) / bakeFps, offsetMs);
            const delay = Math.max(1, tNextMs - prevMs);
            sumDelay += delay;
            prevMs = tNextMs;
            frameTimes.push(tSec);
          }
          const avgDelay = Math.max(1, Math.round(sumDelay / frameCount));
          const scaleX = pf.width / bakeSize.w;
          const scaleY = pf.height / bakeSize.h;
          const cmds = [];
          if (Math.abs(scaleX - scaleY) < 0.001) {
            cmds.push(` S,0,${startMs},,${fmtNum(scaleX, 4)}`);
          } else {
            cmds.push(` V,0,${startMs},,${fmtNum(scaleX, 4)},${fmtNum(scaleY, 4)}`);
          }
          cmds.push(` F,0,${startMs},${startMs},${fmtNum(clip.opacity ?? 1, 3)}`);
          if (clip.blend === 'add') cmds.push(` P,0,${startMs},${endMs},A`);
          sprites.push({
            kind: 'animation',
            clipId: clip.id,
            layer,
            origin: 'Centre',
            path: `${animDir}/frame.png`,
            x: 320,
            y: 240,
            frameCount,
            frameDelay: avgDelay,
            loopType: 'LoopOnce',
            commands: cmds,
          });
          animationRequests.push({
            clipId: clip.id,
            trackId: tr.id,
            dir: animDir,
            frameTimes,
            size: bakeSize,
          });
        } else {
          warnings.push({
            code: 'skipped-procedural',
            clipId: clip.id,
            message: `片段 "${clip.label || clip.id}" (${srcType}) 未启用 Animation 烘焙，已跳过。`,
          });
        }
        continue;
      }

      // 变换与基础指令构建
      const tf = clip.transform || { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 };
      const pos = uvToOsu(tf.x, tf.y, pf);
      const sx = Number.isFinite(tf.sx) ? tf.sx : 1;
      const sy = Number.isFinite(tf.sy) ? tf.sy : 1;
      const rot = Number.isFinite(tf.rot) ? tf.rot : 0;
      const baseOpacity = Math.max(0, Math.min(1, Number.isFinite(clip.opacity) ? clip.opacity : 1));
      const fadeSec = Number.isFinite(clip.fadeSec) && clip.fadeSec > 0 ? clip.fadeSec : 0;

      const buildCommonCommands = (srcW, srcH, overridePos = pos, overrideScaleMul = 1, isSolid = false) => {
        const cmds = [];
        const ds = drawSizeForFit(clip.fit || 'contain', pf.width, pf.height, srcW, srcH, sx * overrideScaleMul, sy * overrideScaleMul);

        // 位置 M / MX / MY
        const xSegs = sampleCurveToOsb(clip, 'transform.x', tf.x, evalApi, { tolerance: 0.002 });
        const ySegs = sampleCurveToOsb(clip, 'transform.y', tf.y, evalApi, { tolerance: 0.002 });
        if (xSegs.length > 0 && ySegs.length > 0) {
          for (const seg of xSegs) {
            const px0 = pf.xMin + seg.v0 * pf.width;
            const px1 = pf.xMin + seg.v1 * pf.width;
            cmds.push(` MX,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(px0, 2)},${fmtNum(px1, 2)}`);
          }
          for (const seg of ySegs) {
            const py0 = (1 - seg.v0) * pf.height;
            const py1 = (1 - seg.v1) * pf.height;
            cmds.push(` MY,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(py0, 2)},${fmtNum(py1, 2)}`);
          }
        } else if (xSegs.length > 0) {
          for (const seg of xSegs) {
            const px0 = pf.xMin + seg.v0 * pf.width;
            const px1 = pf.xMin + seg.v1 * pf.width;
            cmds.push(` MX,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(px0, 2)},${fmtNum(px1, 2)}`);
          }
        } else if (ySegs.length > 0) {
          for (const seg of ySegs) {
            const py0 = (1 - seg.v0) * pf.height;
            const py1 = (1 - seg.v1) * pf.height;
            cmds.push(` MY,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(py0, 2)},${fmtNum(py1, 2)}`);
          }
        }

        // 缩放 S / V
        const sxSegs = sampleCurveToOsb(clip, 'transform.sx', sx, evalApi, { tolerance: 0.005 });
        const sySegs = sampleCurveToOsb(clip, 'transform.sy', sy, evalApi, { tolerance: 0.005 });
        const baseScaleX = isSolid ? pf.width * Math.abs(sx) : ds.scaleX;
        const baseScaleY = isSolid ? pf.height * Math.abs(sy) : ds.scaleY;
        if (sxSegs.length > 0 || sySegs.length > 0) {
          const steps = Math.max(sxSegs.length, sySegs.length);
          for (let i = 0; i < steps; i++) {
            const xs = sxSegs[Math.min(i, sxSegs.length - 1)];
            const ys = sySegs[Math.min(i, sySegs.length - 1)];
            const ref = xs || ys;
            const vx0 = Math.abs(xs ? xs.v0 : sx) * (isSolid ? pf.width : ds.scaleX / (Math.abs(sx) || 1));
            const vx1 = Math.abs(xs ? xs.v1 : sx) * (isSolid ? pf.width : ds.scaleX / (Math.abs(sx) || 1));
            const vy0 = Math.abs(ys ? ys.v0 : sy) * (isSolid ? pf.height : ds.scaleY / (Math.abs(sy) || 1));
            const vy1 = Math.abs(ys ? ys.v1 : sy) * (isSolid ? pf.height : ds.scaleY / (Math.abs(sy) || 1));
            cmds.push(` V,${ref.easing},${fmtMs(ref.t0, offsetMs)},${fmtMs(ref.t1, offsetMs)},${fmtNum(vx0, 4)},${fmtNum(vy0, 4)},${fmtNum(vx1, 4)},${fmtNum(vy1, 4)}`);
          }
        } else if (Math.abs(baseScaleX - baseScaleY) < 0.0005 && !isSolid) {
          if (Math.abs(baseScaleX - 1) > 0.0005) {
            cmds.push(` S,0,${startMs},,${fmtNum(baseScaleX, 4)}`);
          }
        } else {
          cmds.push(` V,0,${startMs},,${fmtNum(baseScaleX, 4)},${fmtNum(baseScaleY, 4)}`);
        }

        // 旋转 R（Artmatic CCW → osu! CW 取反）
        const rotSegs = sampleCurveToOsb(clip, 'transform.rot', rot, evalApi, { tolerance: 0.005 });
        if (rotSegs.length > 0) {
          for (const seg of rotSegs) {
            cmds.push(` R,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(-seg.v0, 4)},${fmtNum(-seg.v1, 4)}`);
          }
        } else if (Math.abs(rot) > 0.0005) {
          cmds.push(` R,0,${startMs},,${fmtNum(-rot, 4)}`);
        }

        // 不透明度 F（合并 fadeSec 与 opacity 曲线）
        const opSegs = sampleCurveToOsb(clip, 'opacity', baseOpacity, evalApi, { tolerance: 0.01 });
        if (opSegs.length > 0) {
          for (const seg of opSegs) {
            cmds.push(` F,${seg.easing},${fmtMs(seg.t0, offsetMs)},${fmtMs(seg.t1, offsetMs)},${fmtNum(Math.max(0, Math.min(1, seg.v0)), 3)},${fmtNum(Math.max(0, Math.min(1, seg.v1)), 3)}`);
          }
        } else if (fadeSec > 0 && endSec - startSec > 0.001) {
          const fi = Math.min(fadeSec, (endSec - startSec) * 0.5);
          const fadeInEnd = fmtMs(startSec + fi, offsetMs);
          const fadeOutStart = fmtMs(endSec - fi, offsetMs);
          cmds.push(` F,0,${startMs},${fadeInEnd},0,${fmtNum(baseOpacity, 3)}`);
          if (fadeOutStart > fadeInEnd) {
            cmds.push(` F,0,${fadeInEnd},${fadeOutStart},${fmtNum(baseOpacity, 3)}`);
          }
          cmds.push(` F,0,${fadeOutStart},${endMs},${fmtNum(baseOpacity, 3)},0`);
        } else {
          cmds.push(` F,0,${startMs},${endMs},${fmtNum(baseOpacity, 3)}`);
        }

        // 翻转 H / V 与加法混合 A
        if (sx < 0) cmds.push(` P,0,${startMs},${endMs},H`);
        if (sy < 0) cmds.push(` P,0,${startMs},${endMs},V`);
        if (clip.blend === 'add') cmds.push(` P,0,${startMs},${endMs},A`);

        return { x: overridePos.x, y: overridePos.y, commands: cmds };
      };

      if (srcType === 'solid') {
        needsWhitePixel = true;
        const [r, g, b] = parseHexRgb(clip.source.color || '#ffffff');
        const built = buildCommonCommands(1, 1, pos, 1, true);
        built.commands.unshift(` C,0,${startMs},,${r},${g},${b}`);
        sprites.push({
          kind: 'sprite',
          clipId: clip.id,
          layer,
          origin: 'Centre',
          path: PIXEL_REL_PATH,
          x: built.x,
          y: built.y,
          commands: built.commands,
        });
      } else if (srcType === 'image') {
        const asset = project.assets ? project.assets[clip.source.assetId] : null;
        if (!asset) {
          warnings.push({
            code: 'missing-asset',
            clipId: clip.id,
            message: `图片片段 "${clip.label || clip.id}" 引用的素材不存在。`,
          });
          continue;
        }
        const rel = `sb/${safeAssetName(asset.name, `${clip.source.assetId}.png`)}`;
        mediaRequests.push({ assetId: asset.id, path: rel });
        const srcW = asset.size?.w || frameW;
        const srcH = asset.size?.h || frameH;
        const built = buildCommonCommands(srcW, srcH);
        sprites.push({
          kind: 'sprite',
          clipId: clip.id,
          layer,
          origin: 'Centre',
          path: rel,
          x: built.x,
          y: built.y,
          commands: built.commands,
        });
      } else if (srcType === 'text') {
        if (!bundle) {
          warnings.push({
            code: 'typography-requires-bundle',
            clipId: clip.id,
            message: `排版片段 "${clip.label || clip.id}" 需要 ZIP 或目录模式才能光栅化导出 PNG。`,
          });
          continue;
        }
        const els = clip.source.doc?.elements || [];
        const docSize = clip.source.doc?.size || { w: frameW, h: frameH };
        for (const el of els) {
          if (el.visible === false) continue;
          const elPath = `sb/typo_${safeFileStem(clip.id)}_${safeFileStem(el.id)}.png`;
          const ex = pf.xMin + ((el.x + (el.w || 0) * 0.5) / (docSize.w || 1)) * pf.width;
          const ey = ((el.y + (el.h || 0) * 0.5) / (docSize.h || 1)) * pf.height;
          const cmds = [` F,0,${startMs},${endMs},${fmtNum((el.opacity ?? 1) * baseOpacity, 3)}`];
          if (clip.blend === 'add') cmds.push(` P,0,${startMs},${endMs},A`);
          sprites.push({
            kind: 'sprite',
            clipId: clip.id,
            elementId: el.id,
            layer,
            origin: 'Centre',
            path: elPath,
            x: ex,
            y: ey,
            commands: cmds,
          });
          typographyRequests.push({ clipId: clip.id, elementId: el.id, docSize, path: elPath });
        }
      } else if (srcType === 'subtitle') {
        if (!bundle) {
          warnings.push({
            code: 'subtitle-requires-bundle',
            clipId: clip.id,
            message: `字幕片段 "${clip.label || clip.id}" 需要 ZIP 或目录模式才能光栅化导出 PNG。`,
          });
          continue;
        }
        const subPath = `sb/sub_${safeFileStem(clip.id)}.png`;
        const built = buildCommonCommands(frameW, frameH);
        sprites.push({
          kind: 'sprite',
          clipId: clip.id,
          layer,
          origin: 'Centre',
          path: subPath,
          x: 320,
          y: 240,
          commands: built.commands,
        });
        subtitleRequests.push({
          clipId: clip.id,
          trackId: tr.id,
          tMid: startSec + (endSec - startSec) * 0.5,
          path: subPath,
        });
      }
    }
  });

  if (exportSamples) {
    for (const tr of audioTracks) {
      if (tr.enabled === false) continue;
      for (const clip of tr.clips || []) {
        if (clip.hidden === true || clip.kind !== 'audio') continue;
        const asset = project.assets ? project.assets[clip.assetId] : null;
        if (!asset) continue;
        const rel = `sb/${safeAssetName(asset.name, `${clip.assetId}.wav`)}`;
        mediaRequests.push({ assetId: asset.id, path: rel });
        samples.push({
          clipId: clip.id,
          timeMs: fmtMs(clip.start, offsetMs),
          layer: 0,
          path: rel,
          volume: gainDbToOsuVolume(clip.gainDb),
        });
      }
    }
  }

  return {
    playfield: pf.mode,
    needsWhitePixel,
    sprites,
    samples,
    mediaRequests,
    typographyRequests,
    subtitleRequests,
    animationRequests,
    warnings,
    stats: {
      spriteCount: sprites.length,
      sampleCount: samples.length,
      animationCount: animationRequests.length,
      warningCount: warnings.length,
    },
  };
}

/**
 * 第二阶段：将 `planOsb` 结果序列化为标准 `.osb` 文本。
 */
export function emitOsb(plan) {
  const lines = [
    '[Events]',
    '//Background and Video events',
  ];

  const layers = ['Background', 'Fail', 'Pass', 'Foreground', 'Overlay'];
  for (const layer of layers) {
    lines.push(`//Storyboard Layer ${layers.indexOf(layer)} (${layer})`);
    for (const sp of plan.sprites) {
      if (sp.layer !== layer) continue;
      if (sp.kind === 'animation') {
        lines.push(
          `Animation,${sp.layer},${sp.origin},"${sp.path}",${fmtNum(sp.x, 2)},${fmtNum(sp.y, 2)},${sp.frameCount},${sp.frameDelay},${sp.loopType || 'LoopOnce'}`
        );
      } else {
        lines.push(`Sprite,${sp.layer},${sp.origin},"${sp.path}",${fmtNum(sp.x, 2)},${fmtNum(sp.y, 2)}`);
      }
      for (const cmd of sp.commands) lines.push(cmd);
    }
  }

  lines.push('//Storyboard Sound Samples');
  for (const smp of plan.samples) {
    lines.push(`Sample,${smp.timeMs},${smp.layer},"${smp.path}",${smp.volume}`);
  }
  lines.push('');
  return lines.join('\r\n');
}

/* ----------------------------------------------------- 浮动面板 UI */

function renderOsuPanel(host, api) {
  const style = document.createElement('style');
  style.textContent = `
    :host { font: 12px/1.45 system-ui, sans-serif; color: var(--fg, #e5e7eb); }
    .wrap { padding: 12px; display: flex; flex-direction: column; gap: 10px; }
    .wrap[data-theme="light"] { color: #18181b; }
    .card { border: 1px solid rgba(128,128,128,.28); border-radius: 6px; padding: 10px; }
    .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .muted { opacity: .72; font-size: 11px; }
    button { border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; border-radius: 4px; padding: 4px 10px; cursor: pointer; }
    button:hover { background: rgba(128,128,128,.16); }
    ul { margin: 6px 0 0; padding-left: 16px; max-height: 140px; overflow: auto; }
  `;
  const wrap = document.createElement('div');
  wrap.className = 'wrap';
  host.append(style, wrap);

  const render = () => {
    const theme = api.ui.theme();
    wrap.dataset.theme = theme.mode;
    const snap = api.project.snapshot();
    const rawPending = api.state.get(RELINK_STATE_KEY);
    const pending = Array.isArray(rawPending) ? rawPending : [];
    const plan = snap ? planOsb(snap, { playfield: 'widescreen', bakeMode: 'skip', bundle: true }) : null;

    wrap.innerHTML = '';

    const gridCard = document.createElement('div');
    gridCard.className = 'card';
    gridCard.innerHTML = `
      <div class="row"><strong>节拍网格</strong><span class="muted">${snap ? `${snap.beatGrid?.bpm ?? 120} BPM` : '-'}</span></div>
      <div class="muted">${snap ? `偏移 ${snap.beatGrid?.offset ?? 0}s · 标记 ${snap.beatMarks?.length ?? 0} · 分段 ${snap.sections?.length ?? 0}` : '无工程'}</div>
    `;
    wrap.append(gridCard);

    const planCard = document.createElement('div');
    planCard.className = 'card';
    planCard.innerHTML = `
      <div class="row"><strong>.osb 预估</strong><span class="muted">${plan ? `${plan.stats.spriteCount} Sprite` : '-'}</span></div>
      <div class="muted">${plan ? `告警 ${plan.stats.warningCount} 条` : ''}</div>
    `;
    wrap.append(planCard);

    const relinkCard = document.createElement('div');
    relinkCard.className = 'card';
    const header = document.createElement('div');
    header.className = 'row';
    header.innerHTML = `<strong>待重连素材</strong><span class="muted">${pending.length}</span>`;
    const btn = document.createElement('button');
    btn.textContent = '重连';
    btn.disabled = pending.length === 0;
    btn.addEventListener('click', async () => {
      try {
        const res = await relinkPending(api);
        api.ui.notify(`已重连 ${res.relinked} 项，剩余 ${res.remaining} 项`, res.relinked > 0 ? 'success' : 'info');
        render();
      } catch (err) {
        api.ui.notify(String(err), 'error');
      }
    });
    header.append(btn);
    relinkCard.append(header);
    if (pending.length > 0) {
      const ul = document.createElement('ul');
      for (const item of pending) {
        const li = document.createElement('li');
        li.textContent = `${item.type === 'audio' ? '音频' : '背景'}: ${item.refName}`;
        ul.append(li);
      }
      relinkCard.append(ul);
    }
    wrap.append(relinkCard);
  };

  render();
  const offProj = api.on('project', render);
  const offTheme = api.on('theme', render);
  return () => {
    offProj();
    offTheme();
  };
}

/* ----------------------------------------------------- 插件清单导出 */

export const plugin = {
  format: 'artmatic-plugin',
  apiVersion: 5,
  id: 'example-osu-storyboard',
  name: 'osu! 谱面与故事版',
  version: '1.0.0',
  author: 'Artmatic Examples',
  description: '导入 .osu 谱面时间轴并导出 .osb 故事版与素材包。',
  permissions: ['timeline:write', 'export:fs', 'import:file'],

  panels: [
    {
      id: 'osu-panel',
      name: 'osu! 故事版',
      icon: 'music',
      kind: 'float',
      width: 300,
      height: 320,
      render: renderOsuPanel,
    },
  ],

  actions: [
    {
      id: 'plan-osb',
      name: '规划 .osb 导出',
      desc: '返回 Sprite 数量、告警与预计文件数。',
      params: [
        {
          key: 'playfield',
          labelKey: '坐标系',
          type: 'select',
          defaultValue: 'widescreen',
          options: [
            { value: 'widescreen', labelKey: '宽屏 854×480' },
            { value: 'standard', labelKey: '标准 640×480' },
          ],
        },
        {
          key: 'bakeMode',
          labelKey: '生成式/视频片段',
          type: 'select',
          defaultValue: 'skip',
          options: [
            { value: 'skip', labelKey: '跳过并告警' },
            { value: 'animation', labelKey: '烘焙 Animation' },
          ],
        },
      ],
      run(api, args) {
        const snap = api.project.snapshot();
        if (!snap) throw new Error('No active project');
        const plan = planOsb(snap, {
          playfield: args.playfield,
          bakeMode: args.bakeMode,
          bundle: true,
          evalApi: api.eval,
        });
        return {
          playfield: plan.playfield,
          stats: plan.stats,
          warnings: plan.warnings,
          needsWhitePixel: plan.needsWhitePixel,
        };
      },
    },
    {
      id: 'parse-osu',
      name: '解析 .osu 文本',
      desc: '预览 BPM、书签、Kiai 与 Break 区间。',
      params: [
        {
          key: 'text',
          labelKey: '.osu 内容',
          type: 'text',
          defaultValue: '',
        },
      ],
      run(_api, args) {
        const parsed = parseOsuBeatmap(String(args.text || ''));
        return {
          metadata: parsed.metadata,
          primaryBeatGrid: parsed.primaryBeatGrid,
          background: parsed.background,
          audioFilename: parsed.general.audioFilename,
          bookmarksCount: parsed.bookmarksMs.length,
          kiaiRanges: parsed.kiaiRanges,
          breaks: parsed.breaks,
          hitObjectsCount: parsed.hitObjects.length,
        };
      },
    },
    {
      id: 'parse-osb',
      name: '解析 .osb 文本',
      desc: '预览变量、精灵、循环展开与触发器告警。',
      params: [
        {
          key: 'text',
          labelKey: '.osb 内容',
          type: 'text',
          defaultValue: '',
        },
      ],
      run(_api, args) {
        const parsed = parseOsb(String(args.text || ''));
        return {
          variables: parsed.variables,
          stats: parsed.stats,
          warnings: parsed.warnings,
        };
      },
    },
    {
      id: 'relink',
      name: '重连缺失素材',
      desc: '按文件名匹配素材池并恢复占位背景或音频。',
      params: [],
      async run(api) {
        return relinkPending(api);
      },
    },
  ],

  exporters: [
    {
      id: 'export-osb',
      name: 'osu! Storyboard (.osb)',
      desc: '导出 .osb 脚本及配套 sb/ 素材。',
      extensions: ['.osb'],
      outputModes: ['file', 'zip', 'directory'],
      params: [
        {
          key: 'playfield',
          labelKey: '坐标系',
          type: 'select',
          defaultValue: 'widescreen',
          options: [
            { value: 'widescreen', labelKey: '宽屏 854×480' },
            { value: 'standard', labelKey: '标准 640×480' },
          ],
        },
        {
          key: 'audioOffsetMs',
          labelKey: '音频偏移 (ms)',
          type: 'range',
          defaultValue: 0,
          min: -5000,
          max: 5000,
          step: 1,
        },
        {
          key: 'bakeMode',
          labelKey: '生成式/视频片段',
          type: 'select',
          defaultValue: 'skip',
          options: [
            { value: 'skip', labelKey: '跳过并告警' },
            { value: 'animation', labelKey: '烘焙 Animation' },
          ],
        },
        {
          key: 'bakeFps',
          labelKey: '烘焙帧率',
          type: 'select',
          defaultValue: '8',
          options: [
            { value: '4', labelKey: '4 fps' },
            { value: '8', labelKey: '8 fps' },
            { value: '12', labelKey: '12 fps' },
            { value: '15', labelKey: '15 fps' },
          ],
        },
        {
          key: 'bakeSize',
          labelKey: '烘焙分辨率',
          type: 'select',
          defaultValue: '480x270',
          options: [
            { value: '320x180', labelKey: '320×180' },
            { value: '480x270', labelKey: '480×270' },
            { value: '640x360', labelKey: '640×360' },
            { value: '854x480', labelKey: '854×480' },
          ],
        },
        {
          key: 'exportSamples',
          labelKey: '导出音频 Sample',
          type: 'checkbox',
          defaultValue: 0,
        },
      ],
      preflight(api, args) {
        const snap = api.project.snapshot();
        if (!snap) return { warnings: [{ code: 'no-project', message: '无当前工程' }], estimatedFiles: 0 };
        const plan = planOsb(snap, {
          playfield: args.playfield,
          audioOffsetMs: args.audioOffsetMs,
          bakeMode: args.bakeMode,
          bakeFps: args.bakeFps,
          bakeSize: args.bakeSize,
          exportSamples: Boolean(args.exportSamples),
          bundle: true,
          evalApi: api.eval,
        });
        const animFrames = plan.animationRequests.reduce((sum, r) => sum + r.frameTimes.length, 0);
        const estimatedFiles =
          1 +
          (plan.needsWhitePixel ? 1 : 0) +
          new Set(plan.mediaRequests.map((m) => m.path)).size +
          plan.typographyRequests.length +
          plan.subtitleRequests.length +
          animFrames;
        return {
          warnings: plan.warnings,
          estimatedFiles,
        };
      },
      async run(api, args, ctx) {
        const snap = api.project.snapshot();
        if (!snap) throw new Error('No active project');
        const bundle = ctx.output.mode !== 'file';
        const stem = safeFileStem(snap.name);
        const plan = planOsb(snap, {
          playfield: args.playfield,
          audioOffsetMs: args.audioOffsetMs,
          bakeMode: args.bakeMode,
          bakeFps: args.bakeFps,
          bakeSize: args.bakeSize,
          exportSamples: Boolean(args.exportSamples),
          bundle,
          evalApi: ctx.eval,
        });

        const entries = [];
        const writtenPaths = new Set();
        const pushEntry = (path, data) => {
          if (writtenPaths.has(path)) return;
          writtenPaths.add(path);
          entries.push({ path, data });
        };

        const totalSteps =
          1 +
          (bundle && plan.needsWhitePixel ? 1 : 0) +
          (bundle ? plan.mediaRequests.length : 0) +
          (bundle ? plan.typographyRequests.length : 0) +
          (bundle ? plan.subtitleRequests.length : 0) +
          (bundle ? plan.animationRequests.reduce((s, r) => s + r.frameTimes.length, 0) : 0);
        let step = 0;

        if (bundle) {
          if (plan.needsWhitePixel) {
            pushEntry(PIXEL_REL_PATH, buildWhitePixelPng());
            ctx.reportProgress(++step / totalSteps);
          }

          for (const req of plan.mediaRequests) {
            if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const blob = await ctx.assets.readBlob(req.assetId);
            if (blob) pushEntry(req.path, blob);
            ctx.reportProgress(++step / totalSteps);
          }

          // 内容哈希去重（排版元素）
          const hashToPath = new Map();
          const pathRewrite = new Map();
          for (const req of plan.typographyRequests) {
            if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const res = await ctx.typography.rasterizeElement(req.clipId, req.elementId, { t: 0, scale: 1 });
            if (res && res.blob) {
              const buf = new Uint8Array(await res.blob.arrayBuffer());
              const hash = fnv1aHex(buf);
              let finalPath = hashToPath.get(hash);
              if (!finalPath) {
                finalPath = `sb/typo_${hash}.png`;
                hashToPath.set(hash, finalPath);
                pushEntry(finalPath, buf);
              }
              pathRewrite.set(req.path, finalPath);
            }
            ctx.reportProgress(++step / totalSteps);
          }
          if (pathRewrite.size > 0) {
            for (const sp of plan.sprites) {
              if (pathRewrite.has(sp.path)) sp.path = pathRewrite.get(sp.path);
            }
          }

          for (const req of plan.subtitleRequests) {
            if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const blob = await ctx.renderFrame(req.tMid, { onlyTrackId: req.trackId, format: 'png' });
            if (blob) pushEntry(req.path, blob);
            ctx.reportProgress(++step / totalSteps);
          }

          for (const req of plan.animationRequests) {
            for (let i = 0; i < req.frameTimes.length; i++) {
              if (ctx.signal.aborted) throw new DOMException('Aborted', 'AbortError');
              const blob = await ctx.renderFrame(req.frameTimes[i], {
                onlyTrackId: req.trackId,
                size: req.size,
                replay: i === 0,
                format: 'png',
              });
              pushEntry(`${req.dir}/frame${i}.png`, blob);
              ctx.reportProgress(++step / totalSteps);
            }
          }
        }

        const osbText = emitOsb(plan);
        const osbBytes = new TextEncoder().encode(osbText);
        const mainPath = `${stem}.osb`;

        if (ctx.output.mode === 'file') {
          await ctx.output.writeFile(mainPath, osbBytes);
          ctx.reportProgress(1);
          return { files: 1, bytes: osbBytes.byteLength };
        }

        pushEntry(mainPath, osbBytes);
        if (ctx.output.mode === 'zip') {
          await ctx.output.writeZip(`${stem}.zip`, entries);
        } else {
          await ctx.output.writeDirectory(entries);
        }
        ctx.reportProgress(1);
        return { files: entries.length, bytes: osbBytes.byteLength };
      },
    },
  ],

  importers: [
    {
      id: 'import-osu',
      name: 'osu! Beatmap (.osu)',
      desc: '导入 .osu 谱面 BPM、书签、Kiai、Break、背景与音频。',
      extensions: ['.osu'],
      targetProject: true,
      params: [
        {
          key: 'beatMarksSource',
          labelKey: '节拍标记来源',
          type: 'select',
          defaultValue: 'bookmarks-timing',
          options: [
            { value: 'bookmarks-timing', labelKey: '书签 + 红线' },
            { value: 'new-combos', labelKey: '新 Combo' },
            { value: 'all-hits', labelKey: '全部物件' },
            { value: 'none', labelKey: '不导入' },
          ],
        },
        {
          key: 'importKiaiSections',
          labelKey: '导入 Kiai 分段',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'bindAudioAndBg',
          labelKey: '绑定音频与背景',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'importEmbeddedStoryboard',
          labelKey: '导入内嵌故事版',
          type: 'checkbox',
          defaultValue: 1,
        },
      ],
      async run(api, file, args) {
        const rawText = await file.text();
        const parsed = parseOsuBeatmap(rawText);
        const result = await importOsuIntoProject(api, parsed, args);
        const importEmbedded = args.importEmbeddedStoryboard === undefined ? true : Boolean(args.importEmbeddedStoryboard);
        if (importEmbedded) {
          const embedded = parseOsb(rawText);
          if (embedded.sprites.length > 0 || embedded.samples.length > 0) {
            result.storyboard = await importOsbIntoProject(api, embedded, args);
          }
        }
        return result;
      },
    },
    {
      id: 'import-osb',
      name: 'osu! Storyboard (.osb)',
      desc: '导入 .osb 精灵、动画、曲线与音效事件。',
      extensions: ['.osb'],
      targetProject: true,
      params: [
        {
          key: 'playfield',
          labelKey: '坐标系',
          type: 'select',
          defaultValue: 'widescreen',
          options: [
            { value: 'widescreen', labelKey: '宽屏 854×480' },
            { value: 'standard', labelKey: '标准 640×480' },
          ],
        },
        {
          key: 'audioOffsetMs',
          labelKey: '音频偏移 (ms)',
          type: 'range',
          defaultValue: 0,
          min: -5000,
          max: 5000,
          step: 1,
        },
        {
          key: 'importSamples',
          labelKey: '导入音效 Sample',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'maxSprites',
          labelKey: '精灵上限',
          type: 'range',
          defaultValue: 500,
          min: 10,
          max: 2000,
          step: 10,
        },
      ],
      async run(api, file, args) {
        const parsed = parseOsb(await file.text());
        return importOsbIntoProject(api, parsed, args);
      },
    },
    {
      id: 'import-osz',
      name: 'osu! Beatmap Package (.osz)',
      desc: '解包 .osz 并自动导入引用到的音频、背景与故事版素材。',
      extensions: ['.osz'],
      targetProject: true,
      params: [
        {
          key: 'difficulty',
          labelKey: '难度筛选',
          type: 'text',
          defaultValue: '',
          placeholderKey: '留空默认首份 .osu',
        },
        {
          key: 'beatMarksSource',
          labelKey: '节拍标记来源',
          type: 'select',
          defaultValue: 'bookmarks-timing',
          options: [
            { value: 'bookmarks-timing', labelKey: '书签 + 红线' },
            { value: 'new-combos', labelKey: '新 Combo' },
            { value: 'all-hits', labelKey: '全部物件' },
            { value: 'none', labelKey: '不导入' },
          ],
        },
        {
          key: 'importKiaiSections',
          labelKey: '导入 Kiai 分段',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'importStoryboard',
          labelKey: '导入故事版',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'importReferencedMedia',
          labelKey: '导入引用素材到素材池',
          type: 'checkbox',
          defaultValue: 1,
        },
        {
          key: 'maxSprites',
          labelKey: '精灵上限',
          type: 'range',
          defaultValue: 500,
          min: 10,
          max: 2000,
          step: 10,
        },
      ],
      async run(api, file, args) {
        return importOszIntoProject(api, file, args);
      },
    },
  ],
};
