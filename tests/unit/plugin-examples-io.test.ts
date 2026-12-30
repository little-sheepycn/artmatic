import { describe, expect, it } from 'vitest';
import { gzipSync } from 'node:zlib';
import { validateManifest } from '../../src/plugins/manifest';
import { PLUGIN_TIMELINE_COMMANDS } from '../../src/plugins/api-types';
import { makeAudioClip } from '../../src/agent/clip-factory';
import { createBlankProject } from '../../src/core/demo-project';
import { ProjectStore } from '../../src/core/project-store';
import { createControlPlane } from '../../src/agent/control-plane';
import { defaultSubtitleStyle } from '../../src/core/subtitle';
import type { ControlContext } from '../../src/agent/types';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as otioPlugin, serializeOtio, parseOtio, relinkPending as otioRelink } from '../../examples/plugins/otio-io.js';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as kdenlivePlugin, serializeKdenlive, parseKdenlive, relinkPending as kdenliveRelink } from '../../examples/plugins/kdenlive-io.js';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as premierePlugin, serializeFcp7Xml, parseFcp7Xml, parsePrprojBestEffort, relinkPending as premiereRelink } from '../../examples/plugins/premiere-xml.js';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as aePlugin, serializeAeJson, serializeAeJsx, parseAeJson, relinkPending as aeRelink } from '../../examples/plugins/after-effects.js';

function makeSampleProject() {
  const p = createBlankProject();
  p.name = 'Interchange Demo';
  p.fps = 30;
  p.resolution = { w: 1280, h: 720 };
  p.duration = 12;
  p.assets = {
    v1: { id: 'v1', kind: 'video', name: 'hero.mp4', durationSec: 10, size: { w: 1280, h: 720 }, hasAudio: true },
    a1: { id: 'a1', kind: 'audio', name: 'bgm.wav', durationSec: 20 },
  };
  p.sections = [{ id: 's1', name: 'Intro', start: 2 }];
  p.tracks = [
    {
      id: 'tv1',
      kind: 'visual',
      name: 'V1',
      enabled: true,
      clips: [
        {
          id: 'c_vid',
          kind: 'source',
          label: 'Hero Shot',
          start: 1,
          end: 5,
          fadeSec: 0,
          blend: 'screen',
          opacity: 0.8,
          fit: 'contain',
          transform: { x: 0.5, y: 0.5, sx: 1.2, sy: 1.2, rot: 0.1 },
          curves: {
            opacity: {
              keys: [
                { t: 0, v: 0, interp: 'linear' },
                { t: 4, v: 1, interp: 'linear' },
              ],
            },
          },
          source: { type: 'video', assetId: 'v1', srcIn: 1.5, speed: 1.5 },
          transitionOut: { defId: 'fade', duration: 0.5, values: {} },
        },
        {
          id: 'c_sub',
          kind: 'source',
          label: 'Title Line',
          start: 5,
          end: 8,
          fadeSec: 0,
          blend: 'normal',
          opacity: 1,
          fit: 'contain',
          transform: { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 },
          curves: {},
          source: { type: 'subtitle', text: 'Hello NLE', style: defaultSubtitleStyle() },
        },
      ],
    },
    {
      id: 'ta1',
      kind: 'audio',
      name: 'A1',
      enabled: true,
      bus: 'master',
      clips: [
        {
          id: 'c_aud',
          kind: 'audio',
          label: 'Music',
          start: 0,
          end: 6,
          fadeSec: 0,
          assetId: 'a1',
          srcIn: 2,
          gainDb: -3,
          curves: {},
        },
      ],
    },
  ];
  return p;
}

function makeFakeApi(initialAssets: Array<{ id: string; kind: string; name: string }> = []) {
  const store = new Map<string, unknown>();
  const rawAssets = [...initialAssets];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let seq = 1;
  return {
    calls,
    store,
    rawAssets,
    pluginId: 'test',
    log() {},
    async transaction<T>(_label: string, fn: () => Promise<T> | T): Promise<T> {
      return await fn();
    },
    project: {
      revision: () => 1,
      snapshot: () => null,
      textClips: () => [],
    },
    assets: {
      list: () => rawAssets,
      meta: (id: string) => rawAssets.find((a) => a.id === id) ?? null,
    },
    ui: {
      notify() {},
      openPanel() {},
      closePanel() {},
      openTypography() {},
      theme: () => ({ mode: 'dark', family: 'dark' }),
    },
    state: {
      get: (k: string) => store.get(k),
      set: (k: string, v: unknown) => {
        store.set(k, v);
      },
    },
    on: () => () => {},
    timeline: {
      async command(name: string, args: Record<string, unknown>) {
        calls.push({ name, args });
        if (name === 'add_track') return { trackId: `tr_${seq++}` };
        if (name === 'add_clip') return { clipId: `cl_${seq++}`, start: args.start, end: args.end };
        return { ok: true };
      },
    },
  };
}

describe('宿主新增能力（add_clip audio / set_transition / targetProject）', () => {
  it('PLUGIN_TIMELINE_COMMANDS 包含 set_transition', () => {
    expect(PLUGIN_TIMELINE_COMMANDS).toContain('set_transition');
  });

  it('makeAudioClip 与 control.addClip 支持 kind: "audio"', async () => {
    const clip = makeAudioClip({ start: 1, end: 4, assetId: 'aud1', srcIn: 0.5, gainDb: -2 });
    expect(clip.kind).toBe('audio');
    expect(clip.srcIn).toBe(0.5);
    expect(clip.gainDb).toBe(-2);

    const p = createBlankProject();
    p.assets.aud1 = { id: 'aud1', kind: 'audio', name: 'beat.wav', durationSec: 10 };
    const ps = new ProjectStore(p);
    const ctx: ControlContext = {
      getStore: () => ps,
      getRenderer: () => null,
      getAssets: () => null,
      getPlayT: () => 0,
      setPlayT: () => {},
      getAudioBuffer: () => null,
      listProjects: () => [],
      saveProject: async () => false,
      openProject: async () => false,
      newProject: async () => null,
      cancelPendingGesture: () => {},
      refreshPreview: () => {},
    };
    const control = createControlPlane(ctx);
    const trRes = await control.addTrack('audio', 'BGM');
    expect(trRes.ok).toBe(true);
    const trackId = trRes.ok ? trRes.data.trackId : '';

    const addRes = await control.addClip(trackId, {
      kind: 'audio',
      start: 0.5,
      end: 3.5,
      assetId: 'aud1',
      srcIn: 1,
      label: 'Beat',
    } as never);
    expect(addRes.ok).toBe(true);
    const addedId = addRes.ok ? addRes.data.clipId : '';
    const placed = ps.findClip(addedId);
    expect(placed?.clip.kind).toBe('audio');
  });

  it('validateManifest 校验 importers[].targetProject 须为布尔', () => {
    const bad = {
      format: 'artmatic-plugin',
      apiVersion: 5,
      id: 'bad-target',
      name: 'Bad',
      permissions: ['import:file'],
      importers: [
        { id: 'imp', name: 'Imp', extensions: ['.xyz'], params: [], targetProject: 'yes', run() {} },
      ],
    };
    const res = validateManifest(bad);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((i) => i.code === 'bad-importer' && i.detail === 'targetProject')).toBe(true);
    }
  });
});

describe('四个 API v5 示例插件清单与往返', () => {
  it('全部 4 个插件均通过 validateManifest 且无警告', () => {
    for (const p of [otioPlugin, kdenlivePlugin, premierePlugin, aePlugin]) {
      const res = validateManifest(p);
      expect(res.ok, p.id).toBe(true);
      if (res.ok) {
        expect(res.warnings, p.id).toEqual([]);
        expect(res.manifest.importers.every((i) => i.targetProject === true), p.id).toBe(true);
      }
    }
  });

  it('OTIO 往返解析与占位一键重连', async () => {
    const otio = serializeOtio(makeSampleProject());
    const parsed = parseOtio(JSON.stringify(otio));
    expect(parsed.name).toBe('Interchange Demo');
    expect(parsed.markers).toEqual([{ name: 'Intro', start: 2 }]);
    expect(parsed.tracks).toHaveLength(2);
    expect(parsed.tracks[0]!.clips[0]!.mediaName).toBe('hero.mp4');
    expect(parsed.tracks[0]!.clips[0]!.speed).toBeCloseTo(1.5, 2);
    expect(parsed.tracks[0]!.transitions.length).toBeGreaterThanOrEqual(1);
    expect(parsed.tracks[1]!.clips[0]!.mediaName).toBe('bgm.wav');

    const api = makeFakeApi();
    const imp = await otioPlugin.importers[0]!.run(
      api as never,
      new File([JSON.stringify(otio)], 'demo.otio'),
    );
    expect(imp).toMatchObject({ imported: 2, missing: 2 });
    expect(api.calls.some((c) => c.name === 'add_clip' && c.args.kind === 'solid' && String(c.args.label).includes('[缺失] hero.mp4'))).toBe(true);
    expect(api.calls.some((c) => c.name === 'set_transition')).toBe(true);
    expect(api.calls.some((c) => c.name === 'edit_sections')).toBe(true);

    // 补入素材后一键重连
    api.rawAssets.push(
      { id: 'new_v', kind: 'video', name: 'HERO.MP4' },
      { id: 'new_a', kind: 'audio', name: 'bgm.wav' },
    );
    const rel = await otioRelink(api as never);
    expect(rel).toEqual({ relinked: 2, remaining: 0 });
    expect(api.calls.some((c) => c.name === 'add_clip' && c.args.kind === 'video' && c.args.assetId === 'new_v')).toBe(true);
    expect(api.calls.some((c) => c.name === 'add_clip' && c.args.kind === 'audio' && c.args.assetId === 'new_a')).toBe(true);
  });

  it('Kdenlive MLT XML 往返解析与一键重连', async () => {
    const xml = serializeKdenlive(makeSampleProject());
    const parsed = parseKdenlive(xml);
    expect(parsed.name).toBe('Interchange Demo');
    expect(parsed.markers).toEqual([{ name: 'Intro', start: 2 }]);
    expect(parsed.tracks).toHaveLength(2);
    expect(parsed.tracks[0]!.clips[0]!.mediaName).toBe('hero.mp4');
    expect(parsed.tracks[0]!.clips[1]!.text).toBe('Hello NLE');
    expect(parsed.tracks[1]!.clips[0]!.mediaName).toBe('bgm.wav');

    const api = makeFakeApi();
    const imp = await kdenlivePlugin.importers[0]!.run(api as never, new File([xml], 'demo.kdenlive'));
    expect(imp).toMatchObject({ imported: 2, missing: 2 });
    api.rawAssets.push({ id: 'v', kind: 'video', name: 'hero.mp4' }, { id: 'a', kind: 'audio', name: 'bgm.wav' });
    expect(await kdenliveRelink(api as never)).toEqual({ relinked: 2, remaining: 0 });
  });

  it('Premiere FCP7 XML 往返解析、.prproj gzip 尽力提取与一键重连', async () => {
    const xml = serializeFcp7Xml(makeSampleProject());
    const parsed = parseFcp7Xml(xml);
    expect(parsed.name).toBe('Interchange Demo');
    expect(parsed.markers).toEqual([{ name: 'Intro', start: 2 }]);
    expect(parsed.tracks).toHaveLength(2);
    expect(parsed.tracks[0]!.clips[0]!.mediaName).toBe('hero.mp4');
    expect(parsed.tracks[0]!.clips[0]!.curves?.opacity?.keys.length).toBe(2);
    expect(parsed.tracks[1]!.clips[0]!.mediaName).toBe('bgm.wav');

    const api = makeFakeApi();
    const imp = await premierePlugin.importers[0]!.run(api as never, new File([xml], 'demo.xml'));
    expect(imp).toMatchObject({ imported: 2, missing: 2 });
    api.rawAssets.push({ id: 'v', kind: 'video', name: 'hero.mp4' }, { id: 'a', kind: 'audio', name: 'bgm.wav' });
    expect(await premiereRelink(api as never)).toEqual({ relinked: 2, remaining: 0 });

    const prprojXml = `<PremiereData><Sequence><Name>MyPR</Name></Sequence><VideoClipTrackItem><Name>shotA.mp4</Name><Start>0</Start><End>${254016000000 * 3}</End></VideoClipTrackItem></PremiereData>`;
    const gz = gzipSync(Buffer.from(prprojXml, 'utf8'));
    const prParsed = await parsePrprojBestEffort(new Uint8Array(gz));
    expect(prParsed.name).toBe('MyPR');
    expect(prParsed.tracks[0]!.clips[0]!.mediaName).toBe('shotA.mp4');
    expect(prParsed.tracks[0]!.clips[0]!.end).toBeCloseTo(3, 2);
  });

  it('After Effects .jsx / .aejson 往返解析与一键重连', async () => {
    const aeJson = serializeAeJson(makeSampleProject());
    const jsx = serializeAeJsx(aeJson);
    expect(jsx).toContain('app.project.items.addComp');
    expect(jsx).toContain('BlendingMode.SCREEN');
    expect(jsx).toContain('setValueAtTime');

    const parsed = parseAeJson(JSON.stringify(aeJson));
    expect(parsed.name).toBe('Interchange Demo');
    expect(parsed.markers).toEqual([{ time: 2, comment: 'Intro' }]);
    expect(parsed.layers.some((l: { type: string; mediaName: string }) => l.type === 'footage' && l.mediaName === 'hero.mp4')).toBe(true);
    expect(parsed.layers.some((l: { type: string; mediaName: string }) => l.type === 'audio' && l.mediaName === 'bgm.wav')).toBe(true);

    const api = makeFakeApi();
    const imp = await aePlugin.importers[0]!.run(api as never, new File([JSON.stringify(aeJson)], 'demo.aejson'));
    expect(imp).toMatchObject({ imported: 2, missing: 2 });
    api.rawAssets.push({ id: 'v', kind: 'video', name: 'hero.mp4' }, { id: 'a', kind: 'audio', name: 'bgm.wav' });
    expect(await aeRelink(api as never)).toEqual({ relinked: 2, remaining: 0 });
  });

  it('Kdenlive 26.08 三层嵌套 tractor 与 OTIO global_start_time=null 帧率/空名回落', () => {
    const nestedKdenlive = `<?xml version="1.0" encoding="utf-8"?>
<mlt LC_NUMERIC="C" producer="main_bin" version="7.40.0">
  <profile width="1920" height="1080" frame_rate_num="25" frame_rate_den="1"/>
  <producer id="producer0"><property name="kdenlive:playlistid">black_track</property></producer>
  <chain id="chain0"><property name="resource">sub/shot.mkv</property><property name="mlt_service">avformat-novalidate</property></chain>
  <playlist id="playlist0"><entry producer="chain0" in="00:00:00.000" out="00:00:04.000"/></playlist>
  <playlist id="playlist1"/>
  <tractor id="tractor0"><property name="kdenlive:audio_track">1</property><track hide="video" producer="playlist0"/><track hide="video" producer="playlist1"/></tractor>
  <playlist id="playlist2"><entry producer="chain0" in="00:00:00.000" out="00:00:02.000"/></playlist>
  <playlist id="playlist3"/>
  <tractor id="tractor1"><track hide="audio" producer="playlist2"/><track hide="audio" producer="playlist3"/></tractor>
  <tractor id="{seq-uuid}">
    <track producer="producer0"/>
    <track producer="tractor0"/>
    <track producer="tractor1"/>
  </tractor>
  <playlist id="main_bin"/>
  <tractor id="tractor4">
    <property name="kdenlive:projectTractor">1</property>
    <track producer="{seq-uuid}"/>
  </tractor>
</mlt>`;
    const kp = parseKdenlive(nestedKdenlive, { fallbackName: '实测工程.kdenlive' });
    expect(kp.name).toBe('实测工程');
    expect(kp.fps).toBe(25);
    expect(kp.tracks).toHaveLength(2);
    expect(kp.tracks[0]!.kind).toBe('audio');
    expect(kp.tracks[0]!.clips[0]!.mediaName).toBe('shot.mkv');
    expect(kp.tracks[1]!.kind).toBe('visual');
    expect(kp.tracks[1]!.clips[0]!.mediaName).toBe('shot.mkv');

    const kdenOtio = JSON.stringify({
      OTIO_SCHEMA: 'Timeline.1',
      name: '',
      global_start_time: null,
      tracks: {
        OTIO_SCHEMA: 'Stack.1',
        children: [
          {
            OTIO_SCHEMA: 'Track.1',
            name: '',
            kind: 'Video',
            source_range: {
              OTIO_SCHEMA: 'TimeRange.1',
              duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 100 },
              start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
            },
            children: [
              {
                OTIO_SCHEMA: 'Clip.2',
                name: 'clip.mkv',
                source_range: {
                  OTIO_SCHEMA: 'TimeRange.1',
                  duration: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 50 },
                  start_time: { OTIO_SCHEMA: 'RationalTime.1', rate: 25, value: 0 },
                },
                active_media_reference_key: 'DEFAULT_MEDIA',
                media_references: {
                  DEFAULT_MEDIA: { OTIO_SCHEMA: 'ExternalReference.1', name: '', target_url: '/tmp/clip.mkv' },
                },
              },
            ],
          },
          { OTIO_SCHEMA: 'Track.1', name: '', kind: 'Video', children: [] },
        ],
      },
    });
    const op = parseOtio(kdenOtio, { fallbackName: '实测.otio' });
    expect(op.name).toBe('实测');
    expect(op.fps).toBe(25);
    expect(op.tracks).toHaveLength(1);
    expect(op.tracks[0]!.clips[0]!.mediaName).toBe('clip.mkv');
  });
});
