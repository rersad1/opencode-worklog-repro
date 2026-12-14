import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { resolveHostCarrierRoute } from './cache-aware.js';
import { createJournal, defaultStorage } from './journal.js';
import { createMemory, memoryOptions } from './memory.js';

const eventTypes = [
  'session.created', 'session.deleted',
  'session.inbox.enqueued', 'session.inbox.delivered', 'session.inbox.cancelled',
  'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted',
  'session.step.started', 'session.step.ended', 'session.step.failed', 'session.retry.scheduled',
  'session.tool.input.started', 'session.tool.called', 'session.tool.success', 'session.tool.failed',
  'session.text.ended',
];

const finite = value => Number.isFinite(value) ? value : null;

export default {
  id: 'local.worklog',
  async setup(ctx) {
    const directory = await realpath(ctx.location.directory);
    const storage = ctx.options?.storageDir ?? defaultStorage();
    const maxChars = ctx.options?.maxTextChars ?? 8000;
    const capture = ctx.options?.captureText === true;
    if (typeof storage !== 'string' || !path.isAbsolute(storage) ||
        !Number.isInteger(maxChars) || maxChars < 100 || maxChars > 100000) {
      throw new Error('worklog: storageDir должен быть абсолютным путём, maxTextChars — целым числом от 100 до 100000');
    }

    const options = memoryOptions(ctx.options?.memory);
    const memory = createMemory(directory, options, {
      hostVersion: ctx.app?.version, route: model => resolveHostCarrierRoute(ctx, model, options),
    });
    const sessions = new Map();
    const opening = new Map();
    const parents = new Map();
    const input = new AbortController();

    function session(id, log) {
      const state = { log, prompt: null, queue: new Set(), calls: new Map(), steps: new Map() };
      sessions.set(id, state);
      return state;
    }

    async function ensureSession(id, meta) {
      if (opening.has(id)) return opening.get(id);
      if (sessions.has(id)) return sessions.get(id);
      const pending = (async () => {
        const parentID = parents.get(id);
        const parent = sessions.get(parentID);
        if (parent) {
          const current = session(id, parent.log);
          current.prompt = parent.prompt;
          await parent.log.emit('session.child_started', 'opencode', {
            session_id: id, parent_session_id: parentID, prompt_id: parent.prompt,
          }, meta);
          return current;
        }
        const log = await createJournal(directory, storage, { captureText: capture, maxTextChars: maxChars });
        const current = session(id, log);
        await log.emit('session.opened', 'worklog', {
          session_id: id, parent_session_id: parentID ?? null,
          project: path.basename(directory), capture_text: capture,
        }, meta);
        return current;
      })();
      opening.set(id, pending);
      try {
        return await pending;
      } finally {
        opening.delete(id);
      }
    }

    async function record(event) {
      const data = event.data;
      if (!data?.sessionID) return;
      const id = data.sessionID;
      if (event.type.startsWith('session.tool.') || event.type.startsWith('session.execution.')) memory.observe?.(event);
      const meta = { at: new Date(event.created).toISOString(), source_event_id: event.id };
      let current = sessions.get(id);

      if (event.type === 'session.created') {
        if (data.parentID) parents.set(id, data.parentID);
        if (sessions.has(data.parentID)) await ensureSession(id, meta);
        return;
      }

      if (event.type === 'session.inbox.enqueued' && data.item.type === 'user') {
        current = await ensureSession(id, meta);
        current.queue.add(data.inboxID);
        const { text: prompt, files } = data.item.payload;
        await current.log.emit('prompt.queued', parents.has(id) ? 'subagent_input' : 'user', {
          session_id: id, prompt_id: data.inboxID, delivery: data.item.delivery,
          prompt: capture ? prompt ?? null : null, attachment_count: files?.length ?? 0,
        }, meta);
        return;
      }

      if (event.type === 'session.deleted') {
        memory.forget(id);
        parents.delete(id);
        sessions.delete(id);
      }
      if (!current) return;

      const message = data.assistantMessageID ?? null;
      const step = current.steps.get(message);
      const context = { session_id: id, prompt_id: step?.prompt ?? current.prompt, assistant_message_id: message };
      const emit = (type, fields, actor = 'opencode') => current.log.emit(type, actor, { ...context, ...fields }, meta);
      const key = JSON.stringify([message, data.id]);

      switch (event.type) {
        case 'session.inbox.delivered':
        case 'session.inbox.cancelled':
          if (current.queue.delete(data.inboxID)) {
            const delivered = event.type === 'session.inbox.delivered';
            if (delivered) current.prompt = data.inboxID;
            await emit(delivered ? 'prompt.delivered' : 'prompt.cancelled', { prompt_id: data.inboxID });
          }
          break;
        case 'session.step.started':
          current.steps.set(message, { prompt: current.prompt, started: finite(data.started) ?? event.created });
          await emit('step.started', {
            agent: data.agent, provider: data.model.providerID, model: data.model.id, variant: data.model.variant ?? null,
          });
          break;
        case 'session.step.ended':
        case 'session.step.failed':
          await emit(event.type === 'session.step.ended' ? 'step.finished' : 'step.failed', {
            finish: data.finish ?? null, usage: data.tokens ?? null, cost: data.cost ?? null,
            duration_ms: step ? Math.max(0, event.created - step.started) : null,
            changed_files: data.files?.slice(0, 100) ?? null,
            changed_file_count: data.files?.length ?? null,
            error: data.error ?? null,
          });
          current.steps.delete(message);
          break;
        case 'session.tool.input.started':
          current.calls.set(key, { name: data.name, called: null });
          break;
        case 'session.tool.called': {
          const call = current.calls.get(key) ?? { name: null };
          call.called = event.created;
          current.calls.set(key, call);
          await emit('tool.call', {
            call_id: data.id, tool: call.name, provider_executed: data.executed,
            arguments: capture ? data.input ?? null : null,
          });
          break;
        }
        case 'session.tool.success':
        case 'session.tool.failed': {
          const call = current.calls.get(key);
          current.calls.delete(key);
          const metadata = data.metadata ?? {};
          const files = Array.isArray(metadata.files) ? metadata.files.filter(file => typeof file?.file === 'string') : [];
          await emit('tool.result', {
            call_id: data.id, tool: call?.name ?? null, call_observed: call?.called != null,
            provider_executed: data.executed,
            status: event.type === 'session.tool.success' ? 'success' : 'error',
            duration_ms: call?.called != null ? Math.max(0, event.created - call.called) : null,
            exit_code: finite(metadata.exit ?? metadata.exitCode),
            output_truncated: typeof metadata.truncated === 'boolean' ? metadata.truncated : null,
            output: capture ? data.content ?? [] : null,
            output_part_count: data.content?.length ?? 0,
            file_changes: files.slice(0, 100).map(file => ({
              path: file.file,
              status: file.status ?? null, additions: finite(file.additions), deletions: finite(file.deletions),
            })),
            error: data.error ?? null,
          });
          break;
        }
        case 'session.text.ended':
          await emit('assistant.text', { ordinal: data.ordinal, content: capture ? data.text ?? null : null });
          break;
        case 'session.retry.scheduled':
          await emit('step.retry', { attempt: data.attempt, error: data.error ?? null });
          break;
        case 'session.execution.started':
          await emit('execution.started', {});
          break;
        case 'session.execution.succeeded':
        case 'session.execution.failed':
        case 'session.execution.interrupted':
          await emit('execution.finished', {
            status: event.type.split('.').at(-1), reason: data.reason ?? null, error: data.error ?? null,
          });
          current.calls.clear();
          current.steps.clear();
          break;
        case 'session.deleted':
          await emit('session.closed', {});
          break;
      }
    }

    async function watch() {
      while (!input.signal.aborted) {
        try {
          for await (const event of ctx.event.subscribe({ types: eventTypes, signal: input.signal })) {
            if (input.signal.aborted) return;
            try {
              await record(event);
            } catch (error) {
              console.error('[worklog] Could not record', event.type, error.code ?? error.name);
            }
          }
        } catch (error) {
          if (input.signal.aborted) return;
          console.error('[worklog] Event stream failed:', error.code ?? error.name);
        }
        if (input.signal.aborted) return;
        memory.eventStreamLost?.();
        for (const log of new Set([...sessions.values()].map(state => state.log))) {
          try { await log.emit('observer.event_stream_failed', 'worklog', {}); }
          catch (error) { console.error('[worklog] Could not record stream gap:', error.code ?? error.name); }
        }
        await sleep(1000, undefined, { signal: input.signal, ref: false }).catch(() => {});
      }
    }

    const context = await ctx.session.hook('context', async event => {
      let decision;
      try {
        decision = await memory.context(event);
      } catch (error) {
        console.error('[worklog] Could not prepare memory decision:', error.code ?? error.name);
        return;
      }
      try {
        const current = await ensureSession(event.sessionID);
        await current.log.emit('memory.decision', 'worklog', {
          ...decision, prompt_id: current.prompt,
          observations: capture ? decision.observations : decision.observations.map(({ path, ...item }) => item),
          impulses: capture ? decision.impulses : decision.impulses.map(({ path, ...item }) => item),
        });
      } catch (error) {
        console.error('[worklog] Could not record memory decision:', error.code ?? error.name);
      }
    });
    const retry = await ctx.session.hook('retry', event => { memory.retry(event); });
    const transport = options.policy === 'cache_aware' && ctx.app?.version === '2.4.2' ?
      await Promise.all([
        ctx.session.hook('model.request', event => { memory.modelRequest(event); }),
        ctx.session.hook('http.request', event => { memory.httpRequest(event); }),
        ctx.session.hook('http.response', event => { memory.httpResponse(event); }),
      ]) : [];
    const promptHook = options.protectedTaskFiles.length
      ? await ctx.session.hook('prompt', event => memory.prompt(event)) : null;
    const watcher = watch();
    return async () => {
      if (options.policy === 'cache_aware') memory.close();
      await Promise.all([context.dispose(), retry.dispose(), promptHook?.dispose(), ...transport.map(hook => hook.dispose())]);
      input.abort();
      await watcher;
      memory.close?.();
    };
  },
};
