import { args, flags } from '@adonisjs/core/ace';
import { AgentCommand, CliRefusal, cliActorRef, opt } from '../src/cli/agent_command.js';
import type { MemoryService } from '../src/memory/memory-service.js';

abstract class MemoryCommand extends AgentCommand {
  protected async memory(): Promise<MemoryService> {
    const { memory } = await this.agentService();
    if (!memory) throw new CliRefusal('`memoryEngine` is not set in config/agent.ts.');
    return memory;
  }
}

/** `agent:memory:banks` — the banks and what each holds. */
export class AgentMemoryBanks extends MemoryCommand {
  static override commandName = 'agent:memory:banks';
  static override description = 'Memory banks, with how much each holds';

  @flags.string({ description: 'Only this tenant' })
  declare tenant?: string;

  protected async execute() {
    const memory = await this.memory();
    const tenantId = opt(this.tenant);
    const banks = await memory.listBanks(tenantId !== undefined ? { tenantId } : undefined);
    this.output(banks, () =>
      this.table(
        ['Bank', 'Tenant', 'Facts', 'Superseded', 'Entities', 'Mental models', 'Last fact'],
        banks.map((row) => [
          row.bank.id,
          row.bank.tenantId ?? '—',
          row.unitCounts.total - row.unitCounts.superseded,
          row.unitCounts.superseded,
          row.entityCount,
          row.mentalModelCount,
          row.lastObservedAt?.slice(0, 10) ?? '—',
        ]),
        'No memory banks.',
      ),
    );
  }
}

/** `agent:memory:reembed` — after changing `memoryEngine.embeddings`. */
export class AgentMemoryReembed extends MemoryCommand {
  static override commandName = 'agent:memory:reembed';
  static override description = 'Embed again what another embedding model (or none) embedded';

  @flags.string({ description: 'Only this bank' })
  declare bank?: string;

  @flags.number({ description: 'Texts per embedding request (default 64)' })
  declare batch?: number;

  protected async execute() {
    const bankId = opt(this.bank);
    const result = await (await this.memory()).reembed({
      ...(bankId !== undefined ? { bankId } : {}),
      ...(this.batch !== undefined ? { batchSize: this.batch } : {}),
    });
    this.output(result, (r) =>
      r.model === null
        ? this.logger.info('Embeddings are off: nothing to embed.')
        : this.logger.success(
            `${r.reembedded} facts and ${r.mentalModels} mental models embedded with ${r.model}.`,
          ),
    );
  }
}

/** `agent:memory:consolidate` — one bank, or all of them. */
export class AgentMemoryConsolidate extends MemoryCommand {
  static override commandName = 'agent:memory:consolidate';
  static override description =
    'Supersede contradicted facts and refresh summaries (one model call per audience)';

  @args.string({ description: 'The bank', required: false })
  declare bank?: string;

  @flags.boolean({ description: 'Every bank' })
  declare all: boolean;

  protected async execute() {
    const memory = await this.memory();
    const bank = opt(this.bank);
    if ((bank === undefined) === !this.all) throw new CliRefusal('Name a bank, or pass --all.');
    const ids = bank !== undefined ? [bank] : (await memory.listBanks()).map((b) => b.bank.id);
    if (bank !== undefined && !(await memory.getBank(bank))) {
      throw new CliRefusal(`There is no memory bank "${bank}".`);
    }
    const results = [];
    for (const bankId of ids) {
      results.push(await memory.consolidate({ bankId, actorRef: cliActorRef() }));
    }
    this.output(results, (rows) =>
      this.table(
        ['Bank', 'Superseded', 'Entities', 'Mental models'],
        rows.map((r) => [r.bankId, r.supersededCount, r.entitiesUpdated, r.mentalModelsUpdated]),
        'No memory banks.',
      ),
    );
  }
}

/** `agent:memory:maintain` — for a cron, when the app does not schedule it with durable. */
export class AgentMemoryMaintain extends MemoryCommand {
  static override commandName = 'agent:memory:maintain';
  static override description = 'Embed what is missing a vector and consolidate what changed';

  @flags.string({ description: 'Only this bank' })
  declare bank?: string;

  @flags.number({ description: 'Consolidate banks with a fact this recent (default 24)' })
  declare hours?: number;

  protected async execute() {
    const bankId = opt(this.bank);
    const result = await (await this.memory()).maintain({
      ...(bankId !== undefined ? { bankId } : {}),
      ...(this.hours !== undefined ? { changedWithinHours: this.hours } : {}),
    });
    this.output(result, (r) => {
      this.logger.success(
        `${r.reembedded} facts embedded and ${r.consolidated.length} banks consolidated.`,
      );
      if (r.failed.length > 0) this.logger.error(`Not consolidated: ${r.failed.join(', ')}`);
    });
    if (result.failed.length > 0) this.exitCode = 1;
  }
}

/** `agent:memory:erase-person` — what `memory.erasePerson` does, asked for by hand. */
export class AgentMemoryErasePerson extends MemoryCommand {
  static override commandName = 'agent:memory:erase-person';
  static override description = 'Erase every memory of a person (needs memoryEngine.person)';

  @args.string({ description: 'The person id' })
  declare person: string;

  @flags.boolean({ description: 'Do not ask' })
  declare force: boolean;

  protected async execute() {
    const memory = await this.memory();
    if (!memory.knowsPeople) {
      throw new CliRefusal('Set `memoryEngine.person` to say where the memories of a person are.');
    }
    const question = `Erase every memory of "${this.person}"? This cannot be undone.`;
    if (!(await this.confirmed(this.force, question))) return;
    this.output(await memory.erasePerson(this.person), (r) =>
      this.logger.success(`Erased ${r.banks} banks, and ${r.units} facts from other banks.`),
    );
  }
}
