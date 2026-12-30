import { describe, expect, it } from 'vitest';
import { unzipSync, zipSync } from 'fflate';
import { validateManifest } from '../../src/plugins/manifest';
import { createExportOutput } from '../../src/plugins/export-output';
import { memoryRoot } from '../../src/project/fs';
import { createBlankProject } from '../../src/core/demo-project';
import { ProjectStore } from '../../src/core/project-store';
import { createControlPlane } from '../../src/agent/control-plane';
import { runPluginTimelineCommand } from '../../src/ui/plugins/plugin-commands';
import type { ControlContext } from '../../src/agent/types';
import type { PluginTimelineCommandName } from '../../src/plugins/api-types';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as osuPlugin, parseOsuBeatmap, parseOsb, importOsbIntoProject, planOsb, emitOsb, buildWhitePixelPng, buildMonotonicKeys, readZipEntries, relinkPending } from '../../examples/plugins/osu-storyboard.js';
// @ts-expect-error standalone zero-dependency ESM example plugin
import { plugin as otioPlugin } from '../../examples/plugins/otio-io.js';

const SAMPLE_OSU = `\uFEFFosu file format v14

[General]
AudioFilename: audio.mp3
AudioLeadIn: 0
PreviewTime: 12000

[Editor]
Bookmarks: 1000,4000,8000

[Metadata]
Title:Test Track
TitleUnicode:测试曲目
Artist:Artmatic
ArtistUnicode:Artmatic
Creator:Tester
Version:Normal

[Events]
0,0,"bg.jpg",0,0
2,5000,7000

[TimingPoints]
500,333.333333333333,4,1,0,100,1,0
2000,-100,4,1,0,100,0,1
6000,-100,4,1,0,100,0,0
9000,400,3,1,0,100,1,0

[HitObjects]
256,192,1000,5,0,0:0:0:0:
100,100,1500,1,0,0:0:0:0:
400,300,2000,5,0,0:0:0:0:
`;

function makeRealApi(store: ProjectStore) {
  const stateMap = new Map<string, unknown>();
  const ctx: ControlContext = {
    getStore: () => store,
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
  return {
    pluginId: 'example-osu-storyboard',
    log() {},
    async transaction<T>(_label: string, fn: () => Promise<T> | T): Promise<T> {
      return await fn();
    },
    project: {
      revision: () => store.version,
      snapshot: () => store.project,
      textClips: () => [],
    },
    assets: {
      list: () => Object.values(store.project.assets),
      meta: (id: string) => store.project.assets[id] ?? null,
    },
    ui: {
      notify() {},
      openPanel() {},
      closePanel() {},
      openTypography() {},
      theme: () => ({ mode: 'dark' as const, family: 'dark' as const }),
    },
    state: {
      get: (k: string) => stateMap.get(k),
      set: (k: string, v: unknown) => {
        stateMap.set(k, v);
      },
    },
    on: () => () => {},
    timeline: {
      command: (name: string, args: Record<string, unknown>) =>
        runPluginTimelineCommand(control, name as PluginTimelineCommandName, args),
    },
  };
}

function makeRichProject() {
  const p = createBlankProject();
  p.name = 'Osu Demo';
  p.fps = 30;
  p.resolution = { w: 1280, h: 720 };
  p.duration = 10;
  p.assets = {
    img1: { id: 'img1', kind: 'image', name: 'hero.png', size: { w: 640, h: 360 } },
    aud1: { id: 'aud1', kind: 'audio', name: 'hit.wav', durationSec: 1.2 },
  };
  p.tracks = [
    {
      id: 'tv_bg',
      kind: 'visual',
      name: 'Background',
      enabled: true,
      clips: [
        {
          id: 'c_solid',
          kind: 'source',
          label: 'Backdrop',
          start: 0,
          end: 4,
          fadeSec: 0.5,
          blend: 'normal',
          opacity: 0.8,
          fit: 'stretch',
          transform: { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 },
          curves: {},
          source: { type: 'solid', color: '#3366ff' },
        },
        {
          id: 'c_hidden',
          kind: 'source',
          label: 'Hidden',
          hidden: true,
          start: 0,
          end: 2,
          fadeSec: 0,
          blend: 'normal',
          opacity: 1,
          fit: 'contain',
          transform: { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 },
          curves: {},
          source: { type: 'solid', color: '#ff0000' },
        },
      ],
    },
    {
      id: 'tv_fg',
      kind: 'visual',
      name: 'Foreground',
      enabled: true,
      clips: [
        {
          id: 'c_img',
          kind: 'source',
          label: 'Hero',
          start: 1,
          end: 5,
          fadeSec: 0,
          blend: 'add',
          opacity: 1,
          fit: 'contain',
          transform: { x: 0.25, y: 0.75, sx: -1, sy: 1, rot: 0.5 },
          curves: {
            'transform.x': {
              mode: 'keyframe',
              keys: [
                { t: 0, v: 0.25, interp: 'linear' },
                { t: 4, v: 0.75, interp: 'linear' },
              ],
            },
            'transform.rot': {
              mode: 'keyframe',
              keys: [
                { t: 0, v: 0, interp: 'linear' },
                { t: 4, v: 1.0, interp: 'linear' },
              ],
            },
            opacity: {
              mode: 'keyframe',
              keys: [
                { t: 0, v: 0, interp: 'linear' },
                { t: 2, v: 1, interp: 'smooth' },
                { t: 4, v: 0.2, interp: 'linear' },
              ],
            },
          },
          source: { type: 'image', assetId: 'img1' },
        },
      ],
    },
    {
      id: 'ta_1',
      kind: 'audio',
      name: 'SFX',
      enabled: true,
      bus: 'master',
      clips: [
        {
          id: 'c_sfx',
          kind: 'audio',
          label: 'Hit',
          start: 2,
          end: 3,
          fadeSec: 0,
          assetId: 'aud1',
          srcIn: 0,
          gainDb: -6,
          curves: {},
        },
      ],
    },
  ];
  return p;
}

describe('example-osu-storyboard 插件清单校验', () => {
  it('validateManifest 通过且无 errors / warnings，ID 全局唯一', () => {
    const res = validateManifest(osuPlugin);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.warnings).toEqual([]);
    expect(res.manifest.id).toBe('example-osu-storyboard');
    expect(res.manifest.apiVersion).toBe(5);
    expect(res.manifest.importers.map((i) => i.id)).toEqual(['import-osu', 'import-osb', 'import-osz']);
    expect(res.manifest.exporters.map((e) => e.id)).toEqual(['export-osb']);
    expect(res.manifest.actions.map((a) => a.id)).toEqual(['plan-osb', 'parse-osu', 'parse-osb', 'relink']);
  });
});

describe('.osu 解析、导入与一键重连', () => {
  it('parseOsuBeatmap 正确提取元数据、红线 BPM、Kiai、Break、书签与 HitObjects', () => {
    const parsed = parseOsuBeatmap(SAMPLE_OSU);
    expect(parsed.metadata.titleUnicode).toBe('测试曲目');
    expect(parsed.general.audioFilename).toBe('audio.mp3');
    expect(parsed.background).toBe('bg.jpg');
    expect(parsed.bookmarksMs).toEqual([1000, 4000, 8000]);
    expect(parsed.breaks).toEqual([{ startMs: 5000, endMs: 7000 }]);
    expect(parsed.primaryBeatGrid.bpm).toBe(180);
    expect(parsed.primaryBeatGrid.offset).toBe(0.5);
    expect(parsed.kiaiRanges).toEqual([{ startMs: 2000, endMs: 6000 }]);
    expect(parsed.hitObjects.length).toBe(3);
    expect(parsed.hitObjects.filter((h: { newCombo: boolean }) => h.newCombo).length).toBe(2);
  });

  it('import-osu 写入节拍网格/标记/分段并创建占位背景，补齐素材后 relinkPending 恢复', async () => {
    const p = createBlankProject();
    const ps = new ProjectStore(p);
    const api = makeRealApi(ps);

    const imp = osuPlugin.importers.find((i: { id: string }) => i.id === 'import-osu');
    const summary = await imp.run(api, new File([SAMPLE_OSU], 'test.osu', { type: 'text/plain' }), {
      beatMarksSource: 'bookmarks-timing',
      importKiaiSections: 1,
      bindAudioAndBg: 1,
      importEmbeddedStoryboard: 1,
    });

    expect(summary.bpm).toBe(180);
    expect(summary.missing).toBe(2);
    expect(ps.project.name).toBe('Artmatic - 测试曲目');
    expect(ps.project.beatGrid.bpm).toBe(180);
    expect(ps.project.beatMarks).toEqual([0.5, 1, 4, 8, 9]);
    expect(ps.project.sections.map((s) => s.name)).toContain('Kiai');
    expect(ps.project.sections.map((s) => s.name)).toContain('Break');

    // 模拟用户把 bg.jpg 和 audio.mp3 拖进素材池
    ps.project.assets.bg_id = { id: 'bg_id', kind: 'image', name: 'bg.jpg', size: { w: 1920, h: 1080 } };
    ps.project.assets.aud_id = { id: 'aud_id', kind: 'audio', name: 'audio.mp3', durationSec: 12 };

    const relinkRes = await relinkPending(api);
    expect(relinkRes).toEqual({ relinked: 2, remaining: 0 });
    const visualClips = ps.project.tracks.filter((t) => t.kind === 'visual').flatMap((t) => t.clips);
    expect(visualClips.some((c) => c.kind === 'source' && c.source.type === 'image' && c.source.assetId === 'bg_id')).toBe(true);
    const audioClips = ps.project.tracks.filter((t) => t.kind === 'audio').flatMap((t) => t.clips);
    expect(audioClips.some((c) => c.kind === 'audio' && c.assetId === 'aud_id')).toBe(true);
  });
});

describe('.osb 解析、导入、分道与往返（Roundtrip）', () => {
  it('parseOsb 支持变量展开、数字层/原点、L 循环展开、T 触发器告警与简写参数', () => {
    const osbText = `\uFEFF[Variables]
$sb=sb/assets
$s=$sb/extra

[Events]
Sprite,3,4,"$s/glow.png",320,240
 F,0,1000,,1
 L,2000,3
  S,0,0,500,1,2
 T,HitSound,1000,3000
  F,0,0,100,1,0
 P,0,1000,3500,A
Animation,4,Centre,"$sb/spark.png",320,240,4,100,LoopOnce
 F,0,0,400,1,0
Sample,1500,0,"$sb/click.wav",80
`;
    const parsed = parseOsb(osbText);
    expect(parsed.variables.$sb).toBe('sb/assets');
    expect(parsed.stats.spriteCount).toBe(1);
    expect(parsed.stats.animationCount).toBe(1);
    expect(parsed.stats.sampleCount).toBe(1);
    expect(parsed.stats.loopExpandedCount).toBe(1);
    expect(parsed.stats.triggerSkippedCount).toBe(1);
    expect(parsed.sprites[0].path).toBe('sb/assets/extra/glow.png');
    expect(parsed.sprites[0].layer).toBe('Foreground');
    expect(parsed.sprites[0].origin).toBe('Centre');
    expect(parsed.sprites[0].minStartMs).toBe(1000);
    expect(parsed.sprites[0].maxEndMs).toBe(3500);
    expect(parsed.sprites[1].firstFramePath).toBe('sb/assets/spark0.png');
    expect(parsed.warnings.some((w: { code: string }) => w.code === 'trigger-skipped')).toBe(true);
  });

  it('Artmatic → emitOsb → parseOsb → import-osb 完整往返并保留属性、翻转、加法混合与曲线', async () => {
    const srcProj = makeRichProject();
    const plan = planOsb(srcProj, { playfield: 'widescreen', exportSamples: true });
    expect(plan.needsWhitePixel).toBe(true);
    const osbText = emitOsb(plan);

    const dstProj = createBlankProject();
    dstProj.name = 'Target Map';
    dstProj.beatGrid = { bpm: 175, offset: 0.25, beatsPerBar: 4 };
    dstProj.assets = {
      hero_dst: { id: 'hero_dst', kind: 'image', name: 'hero.png', size: { w: 640, h: 360 } },
      sfx_dst: { id: 'sfx_dst', kind: 'audio', name: 'hit.wav', durationSec: 1.2 },
    };
    const ps = new ProjectStore(dstProj);
    const api = makeRealApi(ps);

    const imp = osuPlugin.importers.find((i: { id: string }) => i.id === 'import-osb');
    const summary = await imp.run(api, new File([osbText], 'rt.osb', { type: 'text/plain' }), {
      playfield: 'widescreen',
      audioOffsetMs: 0,
      importSamples: 1,
      maxSprites: 500,
    });

    // 不覆盖现有工程名与 BPM
    expect(ps.project.name).toBe('Target Map');
    expect(ps.project.beatGrid.bpm).toBe(175);
    expect(summary.importedSprites).toBe(2);
    expect(summary.importedSamples).toBe(1);

    const visuals = ps.project.tracks.filter((t) => t.kind === 'visual').flatMap((t) => t.clips);
    const solid = visuals.find((c) => c.kind === 'source' && c.source.type === 'solid');
    const hero = visuals.find((c) => c.kind === 'source' && c.source.type === 'image');
    expect(solid && solid.kind === 'source' && solid.source.type === 'solid' && solid.source.color).toBe('#3366ff');
    expect(hero && hero.kind === 'source' && hero.blend).toBe('add');
    if (hero && hero.kind === 'source') {
      expect(hero.transform.x).toBeCloseTo(0.25, 2);
      expect(hero.transform.y).toBeCloseTo(0.75, 2);
      expect(hero.transform.sx).toBeCloseTo(-1, 2);
      expect(hero.transform.sy).toBeCloseTo(1, 2);
      expect(hero.curves['transform.x']?.keys.length).toBeGreaterThanOrEqual(2);
      expect(hero.curves['transform.rot']?.keys.length).toBeGreaterThanOrEqual(2);
      const lastRot = hero.curves['transform.rot']!.keys[hero.curves['transform.rot']!.keys.length - 1].v;
      expect(lastRot).toBeCloseTo(1.0, 2);
      expect(hero.curves.opacity?.keys.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('重叠精灵自动贪心分 lane，且 missing 占位重连时保留 transform/blend/curves', async () => {
    const osb = `[Events]
Sprite,Background,Centre,"sb/a.png",320,240
 F,0,0,4000,0,1
 P,0,0,4000,A
Sprite,Background,Centre,"sb/b.png",100,240
 F,0,1000,3000,1
`;
    const p = createBlankProject();
    const ps = new ProjectStore(p);
    const api = makeRealApi(ps);
    const summary = await importOsbIntoProject(api, parseOsb(osb), { playfield: 'widescreen' });
    expect(summary.importedSprites).toBe(2);
    expect(summary.tracksCreated).toBe(2);
    expect(summary.missing).toBe(2);

    ps.project.assets.a_img = { id: 'a_img', kind: 'image', name: 'a.png', size: { w: 854, h: 480 } };
    const relinkRes = await relinkPending(api);
    expect(relinkRes).toEqual({ relinked: 1, remaining: 1 });
    const aClip = ps.project.tracks
      .filter((t) => t.kind === 'visual')
      .flatMap((t) => t.clips)
      .find((c) => c.kind === 'source' && c.source.type === 'image');
    expect(aClip && aClip.kind === 'source' && aClip.blend).toBe('add');
    expect(aClip && aClip.kind === 'source' && aClip.curves.opacity?.keys.length).toBeGreaterThanOrEqual(2);
  });

  it('import-osu 在 importEmbeddedStoryboard 开启时一并导入内嵌故事版', async () => {
    const osuWithSb = `${SAMPLE_OSU}
[Events]
Sprite,Foreground,Centre,"sb/fx.png",320,240
 F,0,1000,3000,0,1
 P,0,1000,3000,A
`;
    const p = createBlankProject();
    const ps = new ProjectStore(p);
    const api = makeRealApi(ps);
    const imp = osuPlugin.importers.find((i: { id: string }) => i.id === 'import-osu');
    const res = await imp.run(api, new File([osuWithSb], 'embedded.osu', { type: 'text/plain' }), {
      beatMarksSource: 'bookmarks-timing',
      importKiaiSections: 1,
      bindAudioAndBg: 1,
      importEmbeddedStoryboard: 1,
    });
    expect(res.storyboard?.importedSprites).toBe(1);
    const allLabels = ps.project.tracks.flatMap((t) => t.clips.map((c) => c.label));
    expect(allLabels.some((l) => l.includes('fx.png'))).toBe(true);
  });
});

describe('planOsb / buildWhitePixelPng / 真实 createExportOutput 三模式导出', () => {
  it('buildWhitePixelPng 生成合法 PNG（签名 + IHDR + IDAT + IEND）', () => {
    const png = buildWhitePixelPng();
    expect(Array.from(png.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const text = new TextDecoder('latin1').decode(png);
    expect(text).toContain('IHDR');
    expect(text).toContain('IDAT');
    expect(text).toContain('IEND');
  });

  it('preflight 告警覆盖不支持混合模式、quad/crop/key、EffectClip、转场与未烘焙 algo', () => {
    const p = createBlankProject();
    p.tracks = [
      {
        id: 't1',
        kind: 'visual',
        name: 'V1',
        enabled: true,
        clips: [
          {
            id: 'c_warn',
            kind: 'source',
            label: 'Complex',
            start: 0,
            end: 3,
            fadeSec: 0,
            blend: 'screen',
            opacity: 1,
            fit: 'contain',
            transform: { x: 0.5, y: 0.5, sx: 1, sy: 1, rot: 0 },
            quad: { tl: [0, 0], tr: [1, 0], br: [1, 1], bl: [0, 1] },
            crop: { left: 0.1, right: 0, top: 0, bottom: 0 },
            key: { color: '#00ff00', tolerance: 0.2, softness: 0.1, spill: 0 },
            transitionOut: { defId: 'fade', duration: 0.5, values: {} },
            curves: {},
            source: { type: 'algo', generator: 'noise', params: {} },
          },
          {
            id: 'c_eff',
            kind: 'effect',
            label: 'Glow',
            start: 0,
            end: 3,
            fadeSec: 0,
            chain: [],
            curves: {},
          },
        ],
      },
    ];
    const plan = planOsb(p, { bakeMode: 'skip' });
    const codes = new Set(plan.warnings.map((w: { code: string }) => w.code));
    expect(codes.has('unsupported-blend')).toBe(true);
    expect(codes.has('unsupported-quad')).toBe(true);
    expect(codes.has('unsupported-crop')).toBe(true);
    expect(codes.has('unsupported-key')).toBe(true);
    expect(codes.has('unsupported-transition')).toBe(true);
    expect(codes.has('skipped-procedural')).toBe(true);
    expect(codes.has('unsupported-effect-clip')).toBe(true);

    const bakedPlan = planOsb(p, { bakeMode: 'animation', bakeFps: 8, bakeSize: '480x270' });
    expect(bakedPlan.animationRequests.length).toBe(1);
    expect(bakedPlan.animationRequests[0].frameTimes.length).toBe(24);
  });

  it('export-osb 与 export-otio 通过真实 createExportOutput 在 file / zip / directory 三模式下成功写出', async () => {
    const p = makeRichProject();
    const ps = new ProjectStore(p);
    const api = makeRealApi(ps);
    const makeCtx = (output: ReturnType<typeof createExportOutput>['output']) => ({
      signal: new AbortController().signal,
      reportProgress() {},
      assets: {
        meta: (id: string) => p.assets[id] ?? null,
        readBlob: async () => new Blob([new Uint8Array([1, 2, 3, 4])]),
      },
      typography: { rasterizeElement: async () => null },
      eval: {
        curveAt: () => null,
        clipAt: () => null,
        typographyAt: () => null,
      },
      renderFrame: async () => new Blob([buildWhitePixelPng()], { type: 'image/png' }),
      output,
    });

    const osuExporter = osuPlugin.exporters.find((e: { id: string }) => e.id === 'export-osb');
    const otioExporter = otioPlugin.exporters.find((e: { id: string }) => e.id === 'export-otio');

    for (const [label, exp, args, expectPaths] of [
      ['osu', osuExporter, { playfield: 'widescreen', audioOffsetMs: 0, bakeMode: 'skip', bakeFps: '8', bakeSize: '480x270', exportSamples: 1 }, ['Osu Demo.osb', 'sb/pixel.png', 'sb/hero.png', 'sb/hit.wav']],
      ['otio', otioExporter, { includeMedia: 1, bakeProcedural: 0, bakeTypography: 0 }, ['Osu Demo.otio', 'media/hero.png']],
    ] as const) {
      // file mode
      let fileSaved: { name: string; bytes: Uint8Array } | null = null;
      const tFile = createExportOutput({
        mode: 'file',
        signal: new AbortController().signal,
        onDownload: async (blob, name) => {
          fileSaved = { name, bytes: new Uint8Array(await blob.arrayBuffer()) };
        },
      });
      await exp.run(api, args, makeCtx(tFile.output));
      expect(fileSaved, `${label} file mode`).not.toBeNull();
      expect(fileSaved!.bytes.length).toBeGreaterThan(10);

      // zip mode
      let zipSaved: { name: string; bytes: Uint8Array } | null = null;
      const tZip = createExportOutput({
        mode: 'zip',
        signal: new AbortController().signal,
        onDownload: async (blob, name) => {
          zipSaved = { name, bytes: new Uint8Array(await blob.arrayBuffer()) };
        },
      });
      await exp.run(api, args, makeCtx(tZip.output));
      expect(zipSaved, `${label} zip mode`).not.toBeNull();
      expect(zipSaved!.bytes[0]).toBe(0x50); // 'P'
      expect(zipSaved!.bytes[1]).toBe(0x4b); // 'K'
      const entries = unzipSync(zipSaved!.bytes);
      for (const expected of expectPaths) {
        expect(entries[expected], `${label} zip missing ${expected}`).toBeDefined();
      }

      // directory mode
      const root = memoryRoot();
      const tDir = createExportOutput({
        mode: 'directory',
        signal: new AbortController().signal,
        dir: root,
      });
      await exp.run(api, args, makeCtx(tDir.output));
      for (const expected of expectPaths) {
        expect(root.inspect(expected), `${label} dir missing ${expected}`).not.toBeNull();
      }
    }
  });

  it('buildMonotonicKeys 对密集重叠时间点保持严格单调不减，parseOsuBeatmap 主 BPM 避开 1 BPM 特效红线', () => {
    const keys = buildMonotonicKeys(
      [
        { tSec: 1.0, v: 0, interp: 'linear' },
        { tSec: 1.0, v: 1, interp: 'linear' },
        { tSec: 1.0005, v: 0.5, interp: 'linear' },
        { tSec: 1.0008, v: 0.8, interp: 'linear' },
      ],
      1.0,
    );
    for (let i = 1; i < keys.length; i++) {
      expect(keys[i].t).toBeGreaterThanOrEqual(keys[i - 1].t);
    }

    const gimmickOsu = `[TimingPoints]
-1,60000,4,1,0,100,1,0
1000,300,4,1,0,100,1,0
[HitObjects]
256,192,60000,1,0,0:0:0:0:
`;
    const parsed = parseOsuBeatmap(gimmickOsu);
    expect(parsed.primaryBeatGrid.bpm).toBe(200);
    expect(parsed.primaryBeatGrid.offset).toBe(1);
  });

  it('readZipEntries 与 import-osz 仅将实际引用的媒体导入素材池并自动绑定', async () => {
    const enc = new TextEncoder();
    const oszBytes = zipSync({
      'map.osu': enc.encode(SAMPLE_OSU),
      'map.osb': enc.encode('[Events]\nSprite,Foreground,Centre,"sb/used.png",320,240\n F,0,0,2000,1\n'),
      'bg.jpg': buildWhitePixelPng(),
      'sb/used.png': buildWhitePixelPng(),
      'unused-hitsound.wav': enc.encode('RIFF0000WAVE'),
    });

    const entries = readZipEntries(oszBytes);
    expect(entries.has('map.osu')).toBe(true);
    expect(new TextDecoder().decode(await entries.get('map.osu')!())).toContain('Test Track');

    const p = createBlankProject();
    const ps = new ProjectStore(p);
    const baseApi = makeRealApi(ps);
    const importedNames: string[] = [];
    const apiWithImport = {
      ...baseApi,
      assets: {
        ...baseApi.assets,
        async import(input: { name: string }) {
          importedNames.push(input.name);
          const id = `imp_${importedNames.length}`;
          const meta = { id, kind: 'image' as const, name: input.name, size: { w: 1, h: 1 } };
          ps.project.assets[id] = meta;
          return meta;
        },
      },
    };

    const oszImp = osuPlugin.importers.find((i: { id: string }) => i.id === 'import-osz');
    const res = await oszImp.run(apiWithImport, new File([oszBytes], 'pack.osz', { type: 'application/octet-stream' }), {
      difficulty: '',
      beatMarksSource: 'bookmarks-timing',
      importKiaiSections: 1,
      importStoryboard: 1,
      importReferencedMedia: 1,
      maxSprites: 500,
    });
    expect(res.importedAssets).toBe(2);
    expect(importedNames.sort()).toEqual(['bg.jpg', 'used.png']);
    expect(importedNames).not.toContain('unused-hitsound.wav');
    const imageClips = ps.project.tracks
      .filter((t) => t.kind === 'visual')
      .flatMap((t) => t.clips)
      .filter((c) => c.kind === 'source' && c.source.type === 'image');
    expect(imageClips.length).toBe(2);
  });
});
