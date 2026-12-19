import app from '@adonisjs/core/services/app';
import { AgentService } from '../src/agent-service.js';

let agent: AgentService;

/**
 * The singleton `AgentService` bound by `AgentProvider`, ready once the app has booted.
 */
await app.booted(async () => {
  agent = await app.container.make(AgentService);
});

export { agent as default };
