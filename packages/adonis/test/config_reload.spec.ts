import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { configProvider } from '@adonisjs/core';
import { IgnitorFactory } from '@adonisjs/core/factories/core/ignitor';
import type { ApplicationService } from '@adonisjs/core/types';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  type AgentConfig,
  AgentGovernanceConsole,
  AgentRegistry,
  AgentService,
  defineConfig,
  defineTool,
  ToolRegistry,
} from '../src/index.js';
import {
  FakeModelProvider,
  InMemoryAgentStore,
  InMemoryGovernanceQueries,
  InMemoryPricingStore,
} from '../src/testing/index.js';
import { type BootedApp, headerActorResolver } from './helpers/boot-agent-app.js';

const BASE_URL = new URL('../', import.meta.url);

async function boot(rawAgent: unknown): Promise<BootedApp & { service: AgentService }> {
  const ignitor = new IgnitorFactory()
    .withCoreProviders()
    .withCoreConfig()
    .merge({
      rcFileContents: { providers: [() => import('../providers/agent_provider.js')] },
      config: { agent: rawAgent },
    })
    .create(BASE_URL);
  const app = ignitor.createApp('web');
  await app.init();
  await app.boot();
  const router = await app.container.make('router');
  router.use([() => import('@adonisjs/core/bodyparser_middleware')]);
  const server = await app.container.make('server');
  await server.boot();
  const node = createServer(server.handle.bind(server));
  await new Promise<void>((resolve) => node.listen(0, '127.0.0.1', resolve));
  const { port } = node.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    app: app as unknown as ApplicationService,
    service: await app.container.make(AgentService),
    async close() {
      await new Promise<void>((resolve) => node.close(() => resolve()));
      await app.terminate();
    },
  };
}

const actor = { id: 'u1', roles: ['ADMIN'] };

async function chatText(service: AgentService, message = 'hi'): Promise<string> {
  const { runId } = await service.chat({ actor, message });
  let text = '';
  for await (const frame of service.subscribe(runId)) {
    if (frame.t === 'text') text += frame.v;
  }
  return text;
}

function baseConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return defineConfig({
    actorResolver: headerActorResolver,
    pricingStore: false,
    governanceQueries: false,
    model: new FakeModelProvider(() => ({ text: 'v1' })),
    ...overrides,
  });
}

function modelWithText(text: string): FakeModelProvider {
  return new FakeModelProvider(() => ({ text }));
}

function tool(name: string, reply: string) {
  return defineTool({ name, kind: 'read', description: name, input: z.object({}) }, async () => ({
    reply,
  }));
}

const catalog = (providerId: string) => ({
  default: 'm1',
  providers: [
    {
      id: providerId,
      label: providerId,
      models: [{ id: 'm1', label: 'm1', available: true }],
    },
  ],
});

const policyWithCanDecide = (canDecide: boolean) => ({
  requirementFor: () => ({ required: true, approver: 'requester' as const }),
  canDecide: () => canDecide,
});

describe('live config reload — configProvider', () => {
  let booted: BootedApp | null = null;
  afterEach(async () => {
    await booted?.close();
    booted = null;
  });

  it('boots with config/agent.ts exported as a configProvider', async () => {
    let resolutions = 0;
    const source = configProvider.create(async () => {
      resolutions += 1;
      return baseConfig({ model: modelWithText('from-provider') });
    });
    const app = await boot(source);
    booted = app;
    expect(resolutions).toBe(1);
    expect(app.service).toBe(await app.app.container.make(AgentService));
    expect(await chatText(app.service)).toBe('from-provider');
  });

  it('reload() re-resolves the source, keeps the singleton and swaps model, catalog, tools, agents and approvals', async () => {
    let resolutions = 0;
    let current = baseConfig({
      model: modelWithText('first'),
      models: catalog('provider-v1'),
      tools: [tool('old_tool', 'old')],
      agents: [{ name: 'helper', systemPrompt: 'help' }],
      approvalPolicy: policyWithCanDecide(true),
    });
    const source = configProvider.create(async () => {
      resolutions += 1;
      return current;
    });
    const app = await boot(source);
    booted = app;
    const service = app.service;
    const registry = await app.app.container.make(ToolRegistry);
    const agents = await app.app.container.make(AgentRegistry);

    expect(resolutions).toBe(1);
    expect(await chatText(service)).toBe('first');
    expect((await service.toolCatalog(actor)).map((entry) => entry.name)).toContain('old_tool');
    expect((await service.listModels(actor)).providers[0]?.id).toBe('provider-v1');
    expect(
      await service.mayDecide(actor, {
        toolCallId: 'c',
        approver: 'requester',
        requesterRef: 'u1',
      }),
    ).toBe(true);
    expect((await service.listAgents(actor)).some((entry) => entry.name === 'helper')).toBe(true);

    current = baseConfig({
      model: modelWithText('second'),
      models: catalog('provider-v2'),
      tools: [tool('new_tool', 'new')],
      defaultAgent: { name: 'lead', systemPrompt: 'lead' },
      agents: [{ name: 'researcher', systemPrompt: 'research' }],
      approvalPolicy: policyWithCanDecide(false),
    });
    const applied = await service.reload();

    expect(resolutions).toBe(2);
    expect(applied).toBe(current);
    expect(service.config).toBe(current);
    expect(await app.app.container.make(AgentService)).toBe(service);
    expect(await app.app.container.make(ToolRegistry)).toBe(registry);
    expect(await app.app.container.make(AgentRegistry)).toBe(agents);
    expect(await chatText(service)).toBe('second');
    const toolNames = (await service.toolCatalog(actor)).map((entry) => entry.name);
    expect(toolNames).toContain('new_tool');
    expect(toolNames).not.toContain('old_tool');
    expect((await service.listModels(actor)).providers[0]?.id).toBe('provider-v2');
    expect(
      await service.mayDecide(actor, {
        toolCallId: 'c',
        approver: 'requester',
        requesterRef: 'u1',
      }),
    ).toBe(false);
    const listed = await service.listAgents(actor);
    expect(listed.some((entry) => entry.name === 'lead' && entry.isDefault === true)).toBe(true);
    expect(listed.some((entry) => entry.name === 'researcher')).toBe(true);
    expect(listed.some((entry) => entry.name === 'helper')).toBe(false);
  });

  it('reload(nextConfig) applies a config directly without replacing the stored source', async () => {
    const current = baseConfig({ model: modelWithText('source') });
    const source = configProvider.create(async () => current);
    const app = await boot(source);
    booted = app;
    const service = app.service;

    await service.reload(defineConfig({ ...baseConfig(), model: modelWithText('direct') }));
    expect(await chatText(service)).toBe('direct');

    await service.reload();
    expect(await chatText(service)).toBe('source');
  });

  it('keeps the previous config when resolution, validation or building fails', async () => {
    let current = baseConfig({ model: modelWithText('safe') });
    const source = configProvider.create(async () => current);
    const app = await boot(source);
    booted = app;
    const service = app.service;
    const previous = service.config;

    // defineConfig validation failure (malformed path).
    await expect(
      service.reload({ ...baseConfig(), path: 7 } as unknown as AgentConfig),
    ).rejects.toThrow(/`path`/);
    expect(service.config).toBe(previous);
    expect(await chatText(service)).toBe('safe');

    // Model factory throw while building the next runtime.
    await expect(
      service.reload(
        defineConfig({
          ...baseConfig(),
          model: () => {
            throw new Error('model config rejected');
          },
        }),
      ),
    ).rejects.toThrow(/model config rejected/);
    expect(service.config).toBe(previous);
    expect(await chatText(service)).toBe('safe');

    // Source resolves to a config missing both model and engine.
    current = { actorResolver: headerActorResolver } as AgentConfig;
    await expect(service.reload()).rejects.toThrow(/set `model`/);
    expect(service.config).toBe(previous);
    expect(await chatText(service)).toBe('safe');
  });
});

describe('live config reload — plain config compatibility', () => {
  let booted: BootedApp | null = null;
  afterEach(async () => {
    await booted?.close();
    booted = null;
  });

  it('boots from a plain object and reloads from explicit config and from the plain source', async () => {
    const plain = baseConfig({ model: modelWithText('plain') });
    const app = await boot(plain);
    booted = app;
    const service = app.service;
    expect(await chatText(service)).toBe('plain');

    await service.reload(defineConfig({ ...baseConfig(), model: modelWithText('direct') }));
    expect(await chatText(service)).toBe('direct');

    // Without an argument the stored plain config source is resolved again.
    await service.reload();
    expect(await chatText(service)).toBe('plain');
    expect(service).toBe(await app.app.container.make(AgentService));
  });

  it('refuses boot-only structural changes and keeps the previous config', async () => {
    const plain = baseConfig({ model: modelWithText('safe'), path: 'agent' });
    const app = await boot(plain);
    booted = app;
    const service = app.service;

    await expect(service.reload(defineConfig({ ...plain, path: 'other-agent' }))).rejects.toThrow(
      /cannot change `path`/,
    );
    expect(service.config?.path).toBe('agent');
    expect(await chatText(service)).toBe('safe');

    await expect(
      service.reload(defineConfig({ ...plain, engine: { name: 'engine' } as never })),
    ).rejects.toThrow(/cannot change `engine`/);
    expect(service.config?.engine).toBeUndefined();
    expect(await chatText(service)).toBe('safe');
  });
});

describe('live config reload — pricing + governance', () => {
  let booted: BootedApp | null = null;
  afterEach(async () => {
    await booted?.close();
    booted = null;
  });

  it('swaps the pricing store/read-model in place and refuses a governanceQueries presence change', async () => {
    const pricingA = new InMemoryPricingStore();
    await pricingA.upsertModelPrice({ modelId: 'm1', inputPricePer1m: 1, outputPricePer1m: 2 });
    const pricingB = new InMemoryPricingStore();
    await pricingB.upsertModelPrice({ modelId: 'm1', inputPricePer1m: 9, outputPricePer1m: 10 });
    const governance = new InMemoryGovernanceQueries(new InMemoryAgentStore());
    const source = configProvider.create(async () =>
      baseConfig({ pricingStore: pricingA, governanceQueries: governance }),
    );
    const app = await boot(source);
    booted = app;
    const service = app.service;
    const consoleA = await app.app.container.make(AgentGovernanceConsole);
    const headers = { 'content-type': 'application/json', 'x-actor-id': 'u1' };
    const getPricing = async () =>
      (await (await fetch(`${app.url}/agent/governance/pricing`, { headers })).json()) as Array<{
        modelId: string;
        inputPricePer1m: number;
      }>;

    expect((await getPricing())[0]).toMatchObject({ modelId: 'm1', inputPricePer1m: 1 });
    expect((await consoleA.pricing().listCurrentPrices())[0]?.inputPricePer1m).toBe(1);

    await service.reload(
      defineConfig({
        ...baseConfig(),
        pricingStore: pricingB,
        governanceQueries: governance,
      }),
    );
    expect((await getPricing())[0]).toMatchObject({ modelId: 'm1', inputPricePer1m: 9 });
    expect(await app.app.container.make(AgentGovernanceConsole)).toBe(consoleA);
    expect((await consoleA.pricing().listCurrentPrices())[0]?.inputPricePer1m).toBe(9);

    await expect(
      service.reload(
        defineConfig({ ...baseConfig(), pricingStore: pricingB, governanceQueries: false }),
      ),
    ).rejects.toThrow(/governanceQueries/);
    expect((await getPricing())[0]).toMatchObject({ modelId: 'm1', inputPricePer1m: 9 });
    expect(consoleA.pricing()).toBe(pricingB);
  });
});
