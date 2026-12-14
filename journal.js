import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdir, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sanitizeEvent } from './payload.js';

const changeLabel = { added: 'добавлен', modified: 'изменён', removed: 'удалён' };
const stopLabel = { user: 'по команде пользователя', plugin_unloaded: 'при выгрузке плагина' };

function plain(value) {
  return String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/[\\<>\x60*_#\[\]|~!&]/g, '\\$&');
}

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function excerpt(value, max = 340) {
  if (typeof value !== 'string' || !value.trim()) return '';
  const short = value.trim();
  return plain(short.slice(0, max)) + (short.length > max ? ' …' : '');
}

function agentMarkdown(event, prefix) {
  const { type, data } = event;
  const status = { success: 'успех', error: 'ошибка', succeeded: 'успех', failed: 'ошибка', interrupted: 'прервано' };
  const line = (value) => '- ' + prefix + ' — ' + value;
  const detail = (value) => value ? ' — ' + value : '';
  switch (type) {
    case 'session.opened':
      return '# OpenCode · ' + plain(data.project) + '\n\nСессия — ' + plain(data.session_id) + '\n\n## Хронология\n';
    case 'session.child_started':
      return line('Запущена дочерняя сессия ' + plain(data.session_id) + '.');
    case 'session.closed':
      return line('Сессия удалена в OpenCode.');
    case 'prompt.queued':
      return '\n### Запрос · #' + event.seq + '\n\n' + line(
        (event.actor === 'user' ? 'Промпт пользователя' : 'Задание дочерней сессии') + detail(excerpt(data.prompt?.text, 950)));
    case 'prompt.delivered':
      return line('Запрос принят к исполнению.');
    case 'prompt.cancelled':
      return line('Запрос отменён в очереди.');
    case 'step.started':
      return line('Запрос к модели ' + plain(data.provider + '/' + data.model) + ', агент ' + plain(data.agent) + '.');
    case 'step.finished':
    case 'step.failed': {
      const files = data.changed_files?.length ? '\n  - Файлы по снимку OpenCode — ' +
        data.changed_files.slice(0, 10).map(plain).join(', ') + (data.changed_file_count > 10 ? ', …' : '') : '';
      const usage = data.usage ? ' · вход ' + data.usage.input + ', выход ' + data.usage.output : '';
      return line('Шаг модели ' + (type === 'step.failed' ? 'завершился ошибкой' : 'завершён') +
        usage + detail(excerpt(data.error?.message?.text))) + files;
    }
    case 'step.retry':
      return line('Назначена повторная попытка ' + data.attempt + detail(excerpt(data.error?.message?.text)));
    case 'memory.decision': {
      if (data.retry) return null;
      const count = (name, values) => data.truncation?.[name]?.original_count ?? values?.length ?? 0;
      const cuts = Object.entries(data.truncation ?? {}).map(([name, stats]) =>
        plain(name) + ' ' + stats.retained_count + '/' + stats.original_count);
      const truncated = cuts.length ? ' · сохранено элементов после усечения — ' + cuts.join(', ') : '';
      if (data.cleanup) {
        return line('Память, шаг ' + data.step + ' · ' + plain(data.policy) + ' · без бюджета' +
          ' · ' + data.before_bytes + ' → ' + data.after_bytes + ' байт' +
          ' · точных дублей ' + data.cleanup.exact_duplicate_results + ', заменено ' + count('duplicate_calls', data.duplicate_calls) +
          ', устаревших результатов ' + data.cleanup.stale_results +
          (data.policy === 'event' ? ', кратких записей ' + count('cleanup.detail_calls', data.cleanup.detail_calls) +
            ', восстановлено ' + count('restored', data.restored) : '') + truncated + '.');
      }
      return line('Память, шаг ' + data.step + ' · ' + plain(data.policy) +
        ' · ' + data.before_bytes + ' → ' + data.after_bytes + ' байт при бюджете ' + data.budget_bytes +
        ' · оставлено ' + count('kept', data.kept) + ', сокращено ' + count('shortened', data.shortened) +
        ', восстановлено ' + count('restored', data.restored) + ', устарело ' + count('stale', data.stale) +
        (data.protected_over_budget ? ' · защищённые результаты превышают бюджет' :
          data.minimum_over_budget ? ' · результаты и короткие замены превышают бюджет' : '') + truncated + '.');
    }
    case 'tool.call': {
      const args = data.arguments;
      const label = args?.command ?? args?.path ?? args?.pattern ?? args?.query ?? args?.preview ??
        (args == null ? '' : JSON.stringify(args));
      return line('Вызов **' + plain(data.tool ?? data.call_id) + '**' + detail(excerpt(label?.text ?? label)));
    }
    case 'tool.result': {
      const output = data.output?.find(part => part.type === 'text');
      const result = excerpt(data.error?.message?.text ?? output?.text);
      const files = data.file_changes.filter(file => file.path).slice(0, 10)
        .map(file => '  - ' + plain(file.path) + ' (+' + (file.additions ?? '?') + ', -' + (file.deletions ?? '?') + ')');
      return [line('Результат **' + plain(data.tool ?? data.call_id) + '** — ' + status[data.status] +
        (data.exit_code == null ? '' : ', код выхода ' + data.exit_code) + detail(result)), ...files].join('\n');
    }
    case 'assistant.text':
      return line('Ответ агента' + detail(excerpt(data.content?.text, 1200)));
    case 'execution.started':
      return line('Агент начал выполнение.');
    case 'execution.finished':
      return line('Выполнение завершено — ' + status[data.status] +
        detail(excerpt(data.error?.message?.text ?? data.reason)));
    case 'observer.event_stream_failed':
      return line('Поток событий прервался. В журнале возможен пропуск.');
    default:
      return line(plain(type));
  }
}

export function markdown(event) {
  const { data, seq, at } = event;
  const prefix = '**' + plain(at) + '** · #' + seq;
  if (event.schema_version === 2) return agentMarkdown(event, prefix);
  switch (event.type) {
    case 'work.started':
      return [
        '# ' + plain(data.title),
        '',
        'Рабочая копия — ' + plain(data.project),
        '',
        'Начальный коммит — ' + plain(data.head ?? 'ещё нет коммитов'),
        '',
        '## Хронология',
        '',
        '- ' + prefix + ' — начата запись.',
      ].join('\n');
    case 'work.note':
      return '- ' + prefix + ' — заметка пользователя. ' + plain(data.text);
    case 'work.stopped':
      return '- ' + prefix + ' — запись завершена ' + stopLabel[data.reason] + '.';
    case 'files.changed': {
      const context = data.opencode_tools.length ? 'рядом по времени были вызовы OpenCode' : 'вызовов OpenCode в этом интервале не зафиксировано';
      return [
        '- ' + prefix + ' — изменившихся файлов — ' + data.changes.length + '. Автор неизвестен, ' + context + '.',
        ...data.changes.map(change => '  - ' + plain(change.path) + ' — ' + changeLabel[change.kind] +
          (change.evidence === 'stat' ? ' по метаданным' : '')),
      ].join('\n');
    }
    case 'git.head_changed':
      return '- ' + prefix + ' — HEAD изменился на ' + plain(data.after ?? 'ветку без коммитов') + '.';
    case 'user.prompt_submitted':
      return '- ' + prefix + ' — отправлен запрос в OpenCode.';
    case 'opencode.tool_started':
      return '- ' + prefix + ' — OpenCode вызвал инструмент ' + plain(data.tool) + '.';
    case 'opencode.tool_finished':
      return '- ' + prefix + ' — инструмент ' + plain(data.tool) + ' завершён, статус ' + plain(data.status) + '.';
    case 'user.shell_started':
      return '- ' + prefix + ' — команда из OpenCode запущена' +
        (data.command ? ' — ' + plain(data.command) : '') + '.';
    case 'user.shell_finished':
      return '- ' + prefix + ' — команда из OpenCode завершена, состояние ' + plain(data.status) +
        (data.exit_code === null ? '' : ', код выхода ' + data.exit_code) + '.';
    case 'observer.scan_failed':
      return '- ' + prefix + ' — не удалось проверить файлы. Следующая проверка повторит попытку.';
    case 'observer.event_stream_failed':
      return '- ' + prefix + ' — поток событий OpenCode прервался. События shell за этот интервал могут отсутствовать.';
    default:
      return '- ' + prefix + ' — ' + plain(event.type) + '.';
  }
}

export function defaultStorage() {
  const state = process.env.XDG_STATE_HOME ||
    (process.platform === 'win32' && process.env.LOCALAPPDATA) ||
    path.join(os.homedir(), '.local', 'state');
  return path.join(state, 'opencode', 'worklog');
}

export async function createJournal(root, directory, { captureText = false, maxTextChars = 8000 } = {}) {
  const storage = path.resolve(directory);
  if (isWithin(root, storage)) throw new Error('worklog: storageDir должен находиться вне рабочей копии');
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const resolvedStorage = await realpath(storage);
  if (isWithin(root, resolvedStorage)) throw new Error('worklog: storageDir ведёт внутрь рабочей копии');

  const id = randomUUID();
  const now = new Date().toISOString().replace(/[:.]/g, '-');
  const project = path.basename(root).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24) || 'project';
  const suffix = createHash('sha256').update(root).digest('hex').slice(0, 8);
  const destination = path.join(resolvedStorage, project + '-' + suffix + '-' + now + '-' + id.slice(0, 8));
  await mkdir(destination, { mode: 0o700 });
  const jsonl = path.join(destination, 'events.jsonl');
  const report = path.join(destination, 'journal.md');
  await writeFile(jsonl, '', { flag: 'wx', mode: 0o600 });
  await writeFile(report, '', { flag: 'wx', mode: 0o600 });
  let sequence = 0;
  let brokenReport = false;
  let tail = Promise.resolve();

  return {
    emit(type, actor, data, meta = {}) {
      const write = tail.then(async () => {
        const event = sanitizeEvent({
          schema_version: 2, work_id: id, seq: sequence + 1,
          at: meta.at ?? new Date().toISOString(), source_event_id: meta.source_event_id ?? null,
          type, actor, data,
        }, { captureText: captureText === true, maxTextChars });
        await appendFile(jsonl, JSON.stringify(event) + '\n');
        sequence = event.seq;
        if (brokenReport) return;
        const entry = markdown(event);
        if (entry == null) return;
        try {
          await appendFile(report, entry + '\n');
        } catch (error) {
          brokenReport = true;
          console.error('[worklog] Markdown update failed. Rebuild from events.jsonl with render.js.', error.code ?? error.name);
        }
      });
      tail = write.catch(() => {});
      return write;
    },
  };
}
