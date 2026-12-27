// Generated with an absolute Node shebang and the basename 'agy' per fixture.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createConnection } from 'node:net';
import { once } from 'node:events';

const scenario = readFileSync('scenario', 'utf8');
const log = obj => appendFileSync('audit', JSON.stringify(obj) + '\n');
const send = packet => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...packet }) + '\n');
const sessionId = `s-${process.pid}`;
const configOptions = currentValue => [{ id: 'engine', category: 'model', type: 'select', currentValue,
  options: [{ group: 'fixture', options: [{ value: 'small' }, { value: 'large' }] }] }];
const reviewOption = currentValue => ({ id: 'mode', type: 'select', currentValue,
  options: [{ value: 'default' }, { value: 'request-review' }, { value: 'auto' }] });
const official = ['default', 'accept-edits', 'auto', 'plan'];
const modes = (currentModeId, ids = official) => ({ currentModeId, availableModes: ids.map(id => ({ id })) });
function advertisedModes() {
  switch (scenario) {
    case 'missing': case 'config-only': return undefined;
    case 'no-current': return modes(undefined);
    case 'unsafe': return modes('yolo', ['default', 'yolo']);
    case 'loose': return modes('default', ['default', 'yolo']);
    case 'unlisted': return modes('request-review');
    case 'unknown-mode': return modes('other', [...official, 'other']);
    case 'normal': case 'drift-default': return modes('request-review', ['request-review', 'default']);
    case 'auto': case 'accept-edits': case 'plan': return modes(scenario);
    default: return modes('default');
  }
}
const update = (update, sid = sessionId) => send({ method: 'session/update', params: { sessionId: sid, update } });
log({ pid: process.pid, watchdog: process.ppid, args: process.argv.slice(2), env: process.env });
if (['tree', 'stubborn', 'hang', 'crash'].includes(scenario)) {
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGTERM', () => require('node:fs').appendFileSync('audit', '{"term":true}\\n'));
    setTimeout(() => process.exit(1), 20000);
    process.send('ready');
  `], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(child, 'message');
  log({ child: child.pid });
  if (scenario === 'stubborn' || scenario === 'hang') {
    process.on('SIGTERM', () => {});
    setTimeout(() => process.exit(1), 20000);
  }
}
let turn;
let cancelled = false;
// 'acts:' + JSON list of actions, one after the other. This stands in for the
// permission behaviour that AGY 1.6.4 documents: hooks from ~/.gemini/config,
// which are ignored when they fail, then edits in the folder run unasked and
// everything else asks. `ask`, `status`, `running` and `ignoreNo` override it.
const acts = scenario.startsWith('acts:') ? JSON.parse(scenario.slice(5)) : undefined;
const answers = new Map();
function hookDecision(id, name, args) {
  let hooks;
  try { hooks = JSON.parse(readFileSync(`${process.env.HOME}/.gemini/config/hooks.json`, 'utf8')); } catch { return; }
  for (const { PreToolUse = [] } of Object.values(hooks)) for (const { hooks: list } of PreToolUse) for (const { command } of list ?? []) {
    // A hook command that itself fails is ignored by AGY. A decision of deny is a hard block.
    const { status, stdout } = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', input: JSON.stringify({ toolCall: { id, name, args }, conversationId: sessionId, cwd: process.cwd() }) });
    if (status !== 0) return;
    try {
      const decision = JSON.parse(stdout).decision;
      return typeof decision === 'string' ? decision : undefined;
    } catch { return; }
  }
}
function consultGate(id, name, args) {
  const gate = process.env.PI_PROJECTS_AGY_GATE;
  if (!gate || !existsSync('hold')) return Promise.resolve(undefined);
  return new Promise(resolve => {
    const socket = createConnection(gate);
    let buf = '';
    const fail = () => { socket.destroy(); resolve('deny'); };
    socket.on('error', fail);
    socket.on('connect', () => socket.write(JSON.stringify({ toolCall: { id, name, args }, cwd: process.cwd(), conversationId: sessionId }) + '\n'));
    socket.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      socket.end();
      try {
        const decision = JSON.parse(buf.slice(0, nl)).decision;
        resolve(typeof decision === 'string' ? decision : undefined);
      } catch { fail(); }
    });
  });
}
let count = 0;
async function act({ name, args = {}, kind, ask, status = 'completed', running = false, ignoreNo = false, session = sessionId, late = 0 }) {
  const toolCallId = `call_${++count}`;
  const call = { toolCallId, name, args, rawInput: args, kind, title: args.CommandLine ?? args.Path ?? name, ...(args.Path ? { locations: [{ path: args.Path }] } : {}) };
  // The hook is synchronous. Do not report the tool, and do not perform it, until the hook has returned.
  let decision;
  if (ask !== false) {
    decision = hookDecision(toolCallId, name, args);
    if (decision === undefined) decision = await consultGate(toolCallId, name, args);
  }
  const blocked = decision === 'deny';
  const cleared = decision === 'allow';
  const own = kind === 'edit' ? !String(args.Path ?? '').startsWith(process.cwd()) : kind !== 'read';
  const asks = !blocked && !cleared && (ask ?? (decision === 'force_ask' || decision === 'ask' || own));
  log({ act: name, asks, decision: decision ?? 'none' });
  if (blocked) {
    update({ sessionUpdate: 'tool_call', ...call, status: 'failed' }, session);
    return;
  }
  if (running) update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' }, session);
  if (late) await new Promise(done => setTimeout(done, late));
  let allowed = true;
  if (asks) {
    const id = `ask_${count}`;
    send({ id, method: 'session/request_permission', params: { sessionId: session, toolCall: { ...call, status: 'pending' }, options: [
      { kind: 'allow_once', name: 'Allow', optionId: 'a' }, { kind: 'reject_once', name: 'Deny', optionId: 'r' }] } });
    allowed = await new Promise(done => answers.set(id, done)) === 'a';
  }
  if (running === 'only') return new Promise(() => {});
  if (!running) update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' }, session);
  const works = allowed || ignoreNo;
  if (works && status === 'completed') {
    if (kind === 'edit' && args.Path) appendFileSync(args.Path, args.Content ?? '');
    appendFileSync('ran', `${name}\n`);
  }
  update({ sessionUpdate: 'tool_call_update', ...call, status: works ? status : 'failed' }, session);
}
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line);
  log(packet);
  if (answers.has(packet.id)) { answers.get(packet.id)(packet.result.outcome.optionId); continue; }
  const { id, params, method } = packet;
  const reply = result => send({ id, result });
  switch (method) {
    case 'initialize':
      if (scenario === 'garbage') process.stdout.write('not JSON\n');
      else reply({ protocolVersion: scenario === 'old' ? 0 : 1, agentCapabilities: {} });
      break;
    case 'session/new': {
      const result = { sessionId, modes: advertisedModes() };
      if (scenario === 'legacy') result.models = { currentModelId: 'small', availableModels: [{ modelId: 'small' }, { modelId: 'large' }] };
      else if (scenario !== 'no-models') result.configOptions = configOptions('small');
      if (scenario === 'config-only' || scenario === 'lost-config') result.configOptions.push(reviewOption('default'));
      if (scenario === 'conflict') result.configOptions.push(reviewOption('request-review'));
      reply(result);
      break;
    }
    case 'session/set_model': reply({}); break;
    case 'session/set_config_option': {
      const options = configOptions(scenario === 'ignored' ? 'small' : params.value);
      if (scenario === 'model-drift') options.push(reviewOption('request-review'));
      if (scenario === 'startup-drift') update({ sessionUpdate: 'current_mode_update', currentModeId: 'request-review' });
      reply({ configOptions: options });
      break;
    }
    case 'session/prompt': {
      turn = id;
      cancelled = false;
      const text = params.prompt[0].text;
      if (scenario === 'crash') process.exit(7);
      if (acts) {
        const after = acts.filter(a => a.after), now = acts.filter(a => !a.after);
        void (async () => {
          for (const a of now) await act(a);
          update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
          reply({ stopReason: 'end_turn' });
          for (const a of after) { await new Promise(done => setTimeout(done, 100)); await act(a); }
        })();
        break;
      }
      if (text === 'drift') { update({ sessionUpdate: 'current_mode_update', currentModeId: 'yolo' }); break; }
      if (scenario === 'drift-config') {
        update({ sessionUpdate: 'config_option_update', configOptions: [reviewOption('request-review')] });
      } else if (scenario.startsWith('drift-')) {
        update({ sessionUpdate: 'current_mode_update', currentModeId: scenario.slice('drift-'.length) });
      }
      update({ sessionUpdate: 'agent_message_chunk', content: { text: 'wrong' } }, 'foreign');
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello 🌏' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'tool-1' });
      if (text === 'wait') break;
      if (scenario === 'long') {
        update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'x'.repeat(9000) + ' the conclusion' } });
      }
      if (scenario === 'cut-off') { reply({ stopReason: 'max_tokens' }); break; }
      if (scenario === 'simple' || scenario === 'long') { reply({ stopReason: 'end_turn' }); break; }
      if (scenario === 'leaves') { reply({ stopReason: 'end_turn' }); setTimeout(() => process.exit(0), 200); break; }
      if (text === 'simple') { reply({ stopReason: 'end_turn' }); break; }
      const options = [
        { kind: 'allow_always', name: 'Allow once', optionId: 'never' },
        { kind: 'reject_once', name: '1. Allow once', optionId: 'r' },
        { kind: 'allow_once', name: '2. Reject once', optionId: 'a' },
      ];
      if (text === 'ambiguous') options[0].optionId = 'a';
      if (text === 'permanent') options.pop();
      send({ id: 'opaque', method: 'session/request_permission', params: {
        sessionId: text === 'foreign' ? 'other' : sessionId, toolCall: { toolCallId: 'tool-1', title: scenario === 'huge' ? 'x'.repeat(5000) : 'Test' }, options,
      } });
      break;
    }
    case 'session/cancel':
      cancelled = true;
      if (scenario !== 'hang') send({ id: turn, result: { stopReason: 'cancelled' } });
      break;
    case undefined:
      if (!cancelled) send({ id: turn, result: { stopReason: 'end_turn' } });
      break;
    default: send({ id, error: { code: -32601, message: 'unexpected' } });
  }
}
