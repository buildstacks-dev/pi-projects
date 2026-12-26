import type { Launch } from './launch.js';
import type { Packet, Wire } from './wire.js';

export type Session = Readonly<{
  sessionId: string;
  models: readonly string[];
  modelId?: string;
}>;

function choices(option: Packet): string[] {
  if (option.type !== 'select' || !Array.isArray(option.options)) throw Error('Invalid ACP select option');
  const values = option.options.flatMap((item: Packet) => item.options ?? [item]).map(item => item.value);
  if (!values.every(value => typeof value === 'string' && value.length) || !values.includes(option.currentValue)) {
    throw Error('Invalid ACP select values');
  }
  return values;
}

// Only pins AGY to its ordinary mode, so it is not in auto or accept-edits. The
// mode is no proof that AGY asks: 1.6.4 edits files in its folder in "default"
// without a question. The hook and ActionGuard deal with that.
const officialModes = ['default', 'accept-edits', 'auto', 'plan'];

export class ModeGuard {
  private pinned?: string;
  private configured = false;

  // Notifications can interleave with session/new or model selection. They
  // must agree with discovery, never substitute for it, even during startup.
  private observe(id: unknown) {
    if ((id !== 'request-review' && id !== 'default') || (this.pinned && this.pinned !== id)) {
      throw Error('Unsafe or changed ACP mode');
    }
    this.pinned = id;
  }

  confirm(modes?: Packet) {
    const current = modes?.currentModeId;
    const ids = Array.isArray(modes?.availableModes) ? modes.availableModes.map((m: Packet) => m?.id) : [];
    if (!ids.includes(current) || !ids.every((id: unknown) => typeof id === 'string' && id.length) ||
        new Set(ids).size !== ids.length || (current === 'default' &&
          (ids.length !== officialModes.length || !officialModes.every(id => ids.includes(id))))) {
      throw Error('AGY must advertise its ordinary mode as active');
    }
    this.observe(current);
  }

  checkConfig(modes: Packet[]) {
    if (this.configured && !modes.length) throw Error('ACP mode disappeared');
    for (const mode of modes) {
      choices(mode); // validates that the current value is advertised
      this.observe(mode.currentValue);
      this.configured = true;
    }
  }

  checkUpdate(update: Packet) {
    if (update.sessionUpdate === 'current_mode_update') this.observe(update.currentModeId);
    if (update.sessionUpdate === 'config_option_update') options(this, update.configOptions);
  }
}

function options(guard: ModeGuard, list: Packet[] = []) {
  if (!Array.isArray(list)) throw Error('Invalid ACP configuration');
  const isMode = (key: unknown) => typeof key === 'string' && /^(mode|permissions?|permission[-_]?mode)$/i.test(key);
  const modes = list.filter(o => isMode(o.category) || isMode(o.id));
  guard.checkConfig(modes);
  const models = list.filter(o => o.category === 'model' || o.id === 'model');
  if (models.length > 1 || (models.length && (modes.includes(models[0]) ||
      !models[0].id || typeof models[0].id !== 'string' || list.filter(o => o.id === models[0].id).length !== 1))) {
    throw Error('Ambiguous ACP model configuration');
  }
  return models[0] as Packet | undefined;
}

export async function openSession(wire: Wire, config: Launch, guard: ModeGuard): Promise<Session> {
  const init = await wire.call('initialize', { protocolVersion: 1, clientCapabilities: {} });
  if (init.protocolVersion !== 1) throw Error('ACP v1 required');
  const session = await wire.call('session/new', { cwd: config.cwd, mcpServers: [] });
  const { sessionId, modes } = session;
  if (!sessionId || typeof sessionId !== 'string') throw Error('Missing ACP session ID');
  guard.confirm(modes);
  const model = options(guard, session.configOptions);
  // Prefer stable session configuration. Only use legacy set_model when
  // session/new explicitly advertises a legacy model catalogue instead.
  const models: string[] = model ? choices(model) : session.models?.availableModels.map((m: Packet) => m.modelId) ?? [];
  const current = model ? model.currentValue : session.models?.currentModelId;
  if (!models.every(id => typeof id === 'string' && id) || new Set(models).size !== models.length ||
      (current !== undefined && !models.includes(current))) throw Error('Invalid ACP model catalogue');
  const { modelId } = config;
  if (modelId && !models.includes(modelId)) throw Error('AGY does not advertise this model');
  if (modelId && modelId !== current) {
    if (model) {
      const result = await wire.call('session/set_config_option', { sessionId, configId: model.id, value: modelId });
      const updated = options(guard, result.configOptions);
      if (!updated || updated.id !== model.id || updated.currentValue !== modelId) {
        throw Error('AGY did not confirm the model');
      }
    } else await wire.call('session/set_model', { sessionId, modelId });
  }
  return Object.freeze({ sessionId, models: Object.freeze(models), modelId: modelId ?? current });
}
