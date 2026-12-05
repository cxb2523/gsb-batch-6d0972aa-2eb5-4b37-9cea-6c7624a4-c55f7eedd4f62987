import { beforeEach, describe, expect, it, vi } from "vitest";

// Прогоняет сгенерированный исходник SamplerProcessor так, как это сделал бы
// AudioWorklet, плюс проверяет контракт пула главного потока defineWorklet.
const harness = vi.hoisted(() => ({
  modules: [] as string[],
  blobs: new Map<string, Blob>(),
  postMessages: [] as unknown[],
}));

vi.mock('../ctx', () => ({
  ctx: {
    sampleRate: 1000,
    audioWorklet: {
      addModule: async (url: string) => {
        harness.modules.push(await harness.blobs.get(url)!.text());
      },
    },
  },
}));

vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
  const url = `blob:test/${harness.blobs.size}`;
  harness.blobs.set(url, blob as Blob);
  return url;
});
vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => { });

// Заглушка главного AudioWorkletNode: реальный конструктор в node-окружении
// недоступен, но нам нужны port.postMessage и parameters.get.
const SAMPLER_DEFAULTS: Record<string, number> = {
  trigger: 0,
  rate: 1,
  start: 0,
  end: 1,
  loop: 0,
  gain: 1,
};

class FakeAudioWorkletNode {
  port = {
    postMessage: (data: unknown) => {
      harness.postMessages.push(data);
    },
  };

  parameters = new Map<string, { value: number; defaultValue: number }>();

  constructor(_ctx: unknown, _name: string) {
    for (const [name, defaultValue] of Object.entries(SAMPLER_DEFAULTS))
      this.parameters.set(name, { value: defaultValue, defaultValue });
  }
}

vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);

const SamplerProcessor = (await import('./SamplerProcessor')).default as new () => any;

type RunResult = { left: number[]; right: number[] };

const createProcessorHarness = () => {
  let Processor: (new () => any) & { parameterDescriptors: { name: string; defaultValue: number }[] } = null!;

  new Function('registerProcessor', 'AudioWorkletProcessor', harness.modules[0])(
    (_name: string, cls: typeof Processor) => {
      Processor = cls;
    },
    class {
      port = { onmessage: null as null | ((e: { data: unknown }) => void) };
    }
  );

  const processor = new Processor();

  // Обрабатывает блок: параметры по сэмплам, неуказанные — по умолчанию
  const run = (frames: number, params: Record<string, number | number[]> = {}): RunResult => {
    const outL = new Float32Array(frames);
    const outR = new Float32Array(frames);
    const parameters: Record<string, Float32Array> = {};

    for (const { name, defaultValue } of Processor.parameterDescriptors)
      parameters[name] = new Float32Array([defaultValue]);

    for (const [key, value] of Object.entries(params))
      parameters[key] = typeof value === 'number' ? new Float32Array([value]) : new Float32Array(value);

    processor.process([], [[outL, outR]], parameters);
    return { left: [...outL], right: [...outR] };
  };

  const message = (data: unknown) => processor.port.onmessage!({ data });

  return { processor, run, message };
};

const ramp = (n: number, step = 10, from = 0) => Float32Array.from({ length: n }, (_, i) => from + i * step);

describe('Sampler worklet — воспроизведение (поведение не меняется)', () => {
  it('запускает голос по фронту trigger и читает каналы буфера', () => {
    const { processor, run } = createProcessorHarness();
    processor.props.channels = [ramp(8)];

    const out = run(8, { trigger: 1 });

    expect(out.left).toEqual([0, 10, 20, 30, 40, 50, 60, 70]);
    // Моно-буфер используется для обоих каналов
    expect(out.right).toEqual([0, 10, 20, 30, 40, 50, 60, 70]);
    expect(processor.context.voices).toHaveLength(1);
  });

  it('учитывает скорость и окно start/end', () => {
    const h = createProcessorHarness();
    // Канал устанавливается через сообщение, как в реальном приложении
    h.message({ key: 'channels', value: [ramp(8, 1)] });

    expect(h.run(4, { trigger: 1, rate: 2 }).left).toEqual([0, 2, 4, 6]);
  });

  it('зацикливает удерживаемый голос внутри окна', () => {
    const { processor, run } = createProcessorHarness();
    processor.props.channels = [ramp(8)];

    expect(run(10, { trigger: 1, loop: 1 }).left).toEqual([0, 10, 20, 30, 40, 50, 60, 70, 10, 20]);
    expect(processor.context.voices).toHaveLength(1);
  });

  it('остановка trigger снимает held и не создаёт новых голосов', () => {
    const h = createProcessorHarness();
    h.processor.props.channels = [ramp(8)];

    h.run(2, { trigger: [1, 1] });
    const released = h.run(6, { trigger: [0, 0, 0, 0, 0, 0] });
    // Не-loop голос доигрывает до конца окна и удаляется в следующем блоке
    expect(released.left.every(v => Number.isFinite(v))).toBe(true);
    h.run(1, { trigger: 0 });
    expect(h.processor.context.voices).toHaveLength(0);
  });
});

describe('Sampler worklet — чистый сброс声部', () => {
  it('[RESET] очищает голоса и gate и перезапускает с начала нового источника', () => {
    const { processor, run, message } = createProcessorHarness();
    processor.props.channels = [ramp(16)];

    expect(run(4, { trigger: 1 }).left).toEqual([0, 10, 20, 30]);
    expect(processor.context.voices).toHaveLength(1);
    expect(processor.context.gate).toBe(1);

    message('[RESET]');

    expect(processor.context.voices).toEqual([]);
    expect(processor.context.gate).toBe(0);

    // После сброса удержанный trigger даёт свежий голос с позиции 0,
    // а не продолжает старую позицию 4
    expect(run(3, { trigger: 1 }).left).toEqual([0, 10, 20]);
  });

  it('замена массива каналов отбрасывает старые голоса (без игры в новом буфере)', () => {
    const h = createProcessorHarness();
    const oldBuffer = ramp(8); // 0..70
    const newBuffer = ramp(4, 100, 100); // 100,200,300,400

    h.message({ key: 'channels', value: [oldBuffer] });
    expect(h.run(4, { trigger: 1 }).left).toEqual([0, 10, 20, 30]);
    expect(h.processor.context.voices).toHaveLength(1);

    // Смена источника: сначала пустые каналы (как делает Sampler.tsx)
    h.message({ key: 'channels', value: [] });
    expect(h.run(1, { trigger: 1 }).left).toEqual([0]);
    expect(h.processor.context.voices).toEqual([]);

    // Новый файл: удержанный trigger должен запустить новый голос с нуля,
    // а не продолжать старую позицию в чужом буфере
    h.message({ key: 'channels', value: [newBuffer] });
    const out = h.run(4, { trigger: 1 });

    expect(out.left).toEqual([100, 200, 300, 400]);
    // Значения старого буфера не должны появиться в блоке нового источника
    expect(out.left.some(v => [0, 10, 20, 30, 40, 50, 60, 70].includes(v))).toBe(false);
  });

  it('полная последовательность смены источника (RESET -> [] -> новый буфер) даёт только новый файл', () => {
    const h = createProcessorHarness();
    h.processor.props.channels = [ramp(8)];
    h.run(4, { trigger: 1 });

    h.message('[RESET]');
    h.message({ key: 'channels', value: [] });
    expect(h.run(1, { trigger: 1 }).left).toEqual([0]);

    h.message({ key: 'channels', value: [ramp(4, 100, 100)] });
    expect(h.run(4, { trigger: 1 }).left).toEqual([100, 200, 300, 400]);
  });

  it('пустые каналы гасят вывод и очищают голоса', () => {
    const h = createProcessorHarness();
    h.processor.props.channels = [ramp(8)];
    h.run(3, { trigger: 1 });

    h.processor.props.channels = [];
    const out = h.run(8, { trigger: 1 });

    expect(out.left).toEqual(new Array(8).fill(0));
    expect(h.processor.context.voices).toEqual([]);
  });
});

describe('Sampler main-thread node — пул и destroy', () => {
  beforeEach(() => {
    harness.postMessages.length = 0;
  });

  it('destroy возвращает узел в пул, а повторное создание выдаёт тот же чистый экземпляр', () => {
    const first = new SamplerProcessor();
    harness.postMessages.length = 0;

    first.destroy();

    expect(first.pooled).toBe(true);
    expect(harness.postMessages).toContain('[RESET]');

    const second = new SamplerProcessor();

    expect(second).toBe(first);
    // Сброс повторяется в момент выдачи из пула
    expect(harness.postMessages.filter(m => m === '[RESET]').length).toBeGreaterThanOrEqual(2);
    // Пропсы и параметры возвращены к исходным значениям
    expect(second.props.channels).toEqual([]);
    expect(second.trigger.value).toBe(0);
    expect(second.rate.value).toBe(1);
    expect(second.start.value).toBe(0);
    expect(second.end.value).toBe(1);
    expect(second.loop.value).toBe(0);
    expect(second.gain.value).toBe(1);
  });

  it('повторный destroy не дублирует экземпляр в пуле', () => {
    const a = new SamplerProcessor();

    a.destroy();
    a.destroy();

    const b = new SamplerProcessor();
    expect(b).toBe(a);

    // Пул пуст после выдачи — следующий узел создаётся новым
    const c = new SamplerProcessor();
    expect(c).not.toBe(a);
  });

  it('resetContext отправляет [RESET] без сброса пользовательских параметров', () => {
    const node = new SamplerProcessor();
    harness.postMessages.length = 0;

    node.rate.value = 2.5;
    node.resetContext();

    expect(harness.postMessages).toEqual(['[RESET]']);
    // resetContext — только исполнительное состояние, настройки сохраняются
    expect(node.rate.value).toBe(2.5);
  });
});
